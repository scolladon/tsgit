import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { treeOf as commitTreeOf } from '../../../../src/application/commands/internal/history-rewrite.js';
import { asMergeDirtyError } from '../../../../src/application/commands/internal/merge-dirty-error.js';
import {
  attemptNonConflictTree,
  buildConflictIndexEntries,
  withConflictStopStatData,
  withHandSetFlags,
  writeConflictingWorkingTree,
  writeOutcomeToTree,
} from '../../../../src/application/commands/internal/merge-worktree-write.js';
import * as resetWorktreeMod from '../../../../src/application/commands/internal/reset-worktree.js';
import {
  type MergeRunInput,
  mergeRun,
  resolveMergeAuthor,
  resolveMergeCommitter,
  writeNestedTree,
} from '../../../../src/application/commands/merge.js';
import { reset } from '../../../../src/application/commands/reset.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import * as stashMod from '../../../../src/application/commands/stash.js';
import { tagCreate, tagDelete } from '../../../../src/application/commands/tag.js';
import {
  createMergeResultWriter,
  removeChangedOutcome,
} from '../../../../src/application/primitives/apply-merge-to-worktree.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { flattenEscapedTree } from '../../../../src/application/primitives/flatten-tree.js';
import { lstatIfPresent } from '../../../../src/application/primitives/internal/fs-probes.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { survivingDirectoriesOf } from '../../../../src/application/primitives/internal/prune-emptied-directories.js';
import * as sparseMoversMod from '../../../../src/application/primitives/internal/sparse-movers.js';
import { createLeadingPathScanner } from '../../../../src/application/primitives/internal/symlinked-leading-path.js';
import { validateConflictWritePaths } from '../../../../src/application/primitives/internal/validate-merge-write-paths.js';
import * as writeFileMod from '../../../../src/application/primitives/internal/write-working-tree-file.js';
import { looseObjectPath } from '../../../../src/application/primitives/path-layout.js';
import { readBlob } from '../../../../src/application/primitives/read-blob.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../src/application/primitives/read-index.js';
import { readObject, readRawObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import * as streamBlobMod from '../../../../src/application/primitives/stream-blob.js';
import { synthesizeTreeFromIndex } from '../../../../src/application/primitives/synthesize-tree-from-index.js';
import {
  updateConfigEntries,
  updateCoreConfig,
} from '../../../../src/application/primitives/update-config.js';
import { updateRef as seedRef } from '../../../../src/application/primitives/update-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeSymbolicRef } from '../../../../src/application/primitives/write-symbolic-ref.js';
import * as writeTreeMod from '../../../../src/application/primitives/write-tree.js';
import { checkoutOverwriteDirty } from '../../../../src/domain/commands/error.js';
import { DEFAULT_MAX_TREE_DEPTH } from '../../../../src/domain/diff/flat-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { type IndexEntry, STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import {
  NO_PARSER_OFFSET,
  posixIndexPathRules,
} from '../../../../src/domain/git-index/path-validator.js';
import type { MergeConflict, MergeOutcome } from '../../../../src/domain/merge/index.js';
import type {
  AuthorIdentity,
  FileMode,
  FilePath,
  ObjectId,
  RefName,
  Tree,
  TreeEntry,
} from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { CommandRunner } from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  buildSeededContext,
  buildTreeChain,
  DEEP_CHAIN_LEAF_CONTENT,
  deepIndexPath,
  seedMaxTreeDepth,
  serializeIndexFixtureAsync,
} from '../primitives/fixtures.js';
import { stagesOf } from './add-index-fixtures.js';
import { failSourceLoad, snapshotFiles } from './fixtures.js';
import { advanceSubmodule, withSubmodule } from './submodule-fixtures.js';

const writeBlob = async (
  ctx: Awaited<ReturnType<typeof buildSeededContext>>,
  content: string,
): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  });

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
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

describe('merge walk parse', () => {
  const MISSING = `cd${'0'.repeat(38)}` as ObjectId;

  describe.each([
    ['default', {}],
    ['ff-only', { fastForward: 'only' }],
    ['no-ff', { fastForward: 'never' }],
  ] as const)('Given a commit whose parent the store lacks, merged (%s)', (_mode, options) => {
    describe('When merge walks HEAD against it', () => {
      it("Then it logs both of git's lines and is up to date, as git's reduced heads leave none", async () => {
        // Arrange
        const logged: string[] = [];
        const ctx: Context = {
          ...createMemoryContext(),
          logger: { error: (line: string) => logged.push(line) },
        };
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const head = await commit(ctx, { message: 'first', author });
        const tree = (await readObject(ctx, head.id)) as { readonly data: { tree: ObjectId } };
        const broken = await writeObject(ctx, {
          type: 'commit',
          id: '' as ObjectId,
          data: {
            tree: tree.data.tree,
            parents: [MISSING],
            author,
            committer: author,
            message: 'broken\n',
            extraHeaders: [],
          },
        });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: broken, ...options });

        // Assert
        expect({ result, logged, origHead: await resolveRef(ctx, 'ORIG_HEAD' as RefName) }).toEqual(
          {
            result: { kind: 'up-to-date', id: head.id },
            logged: [`Could not read ${MISSING}`, `could not parse commit ${MISSING}`],
            origHead: head.id,
          },
        );
      });
    });
  });

  describe('Given a commit whose parent the store lacks, merged alongside another head', () => {
    describe('When merge reduces the heads', () => {
      it("Then it logs git's lines and is up to date, as git's reduce_heads leaves none", async () => {
        // Arrange
        const logged: string[] = [];
        const ctx: Context = {
          ...createMemoryContext(),
          logger: { error: (line: string) => logged.push(line) },
        };
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const head = await commit(ctx, { message: 'first', author });
        const tree = (await readObject(ctx, head.id)) as { readonly data: { tree: ObjectId } };
        const data = { tree: tree.data.tree, author, committer: author, extraHeaders: [] };
        const broken = await writeObject(ctx, {
          type: 'commit',
          id: '' as ObjectId,
          data: { ...data, parents: [MISSING], message: 'broken\n' },
        });
        const side = await writeObject(ctx, {
          type: 'commit',
          id: '' as ObjectId,
          data: { ...data, parents: [head.id], message: 'side\n' },
        });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: [broken, side] });

        // Assert
        expect({ result, logged, origHead: await resolveRef(ctx, 'ORIG_HEAD' as RefName) }).toEqual(
          {
            result: { kind: 'up-to-date', id: head.id },
            logged: [`Could not read ${MISSING}`, `could not parse commit ${MISSING}`],
            origHead: head.id,
          },
        );
      });
    });
  });
});

describe('merge', () => {
  describe('Given target equals HEAD', () => {
    describe('When merge', () => {
      it('Then result.kind=up-to-date', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c = await commit(ctx, { message: 'first', author });

        // Act
        const result = await mergeRun(ctx, { rev: c.id });

        // Assert
        expect(result.kind).toBe('up-to-date');
      });
    });
  });

  describe('Given an ancestor target', () => {
    describe('When merge', () => {
      it('Then result.kind=fast-forward and branch advances', async () => {
        // Arrange — create main with 1 commit, branch feature, advance feature, switch to main, merge feature.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const c2 = await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        if (result.kind === 'fast-forward') {
          expect(result.id).toBe(c2.id);
        }
      });
    });
  });

  describe('Given HEAD -> refs/heads/s -> refs/heads/x, x an ancestor of the merge target', () => {
    describe('When merge fast-forwards', () => {
      it('Then x moves to the target, s stays symbolic, and both x and HEAD log the move', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c1 = await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'x' });
        await checkout(ctx, { rev: 'x' });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const c2 = await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'x' });
        await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, 'refs/heads/x' as RefName);
        await writeSymbolicRef(ctx, 'HEAD' as RefName, 'refs/heads/s' as RefName);

        // Act
        const result = await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        const xValue = await getRefStore(ctx).resolveDirect('refs/heads/x' as RefName);
        expect(xValue).toEqual({ kind: 'direct', id: c2.id });
        const sValue = await getRefStore(ctx).resolveDirect('refs/heads/s' as RefName);
        expect(sValue).toEqual({ kind: 'symbolic', target: 'refs/heads/x' });
        const xLog = await readReflog(ctx, 'refs/heads/x' as RefName);
        expect(xLog[xLog.length - 1]?.oldId).toBe(c1.id);
        expect(xLog[xLog.length - 1]?.newId).toBe(c2.id);
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog[headLog.length - 1]?.oldId).toBe(c1.id);
        expect(headLog[headLog.length - 1]?.newId).toBe(c2.id);
      });
    });
  });

  describe('Given an ancestor target that adds a file', () => {
    describe('When merge fast-forwards', () => {
      it('Then the working tree and index gain the added file', async () => {
        // Arrange — base f.txt; feature +m.txt; main stays at base → fast-forward.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'base\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm\n');
        await add(ctx, ['m.txt']);
        await commit(ctx, { message: 'feature-add', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — fast-forward materialises m.txt to working tree + index.
        expect(result.kind).toBe('fast-forward');
        const onDisk = await ctx.fs.exists(`${ctx.layout.workDir}/m.txt`);
        const indexPaths = (await readIndex(ctx)).entries.map((e) => e.path).sort();
        expect(onDisk).toBe(true);
        expect(indexPaths).toEqual(['f.txt', 'm.txt']);
      });
    });
  });

  describe("Given an ancestor target + fastForward='never'", () => {
    describe('When merge', () => {
      it('Then a real merge commit is produced', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, {
          rev: 'feature',
          fastForward: 'never',
          message: 'merge',
          author,
        });

        // Assert
        expect(result.kind).toBe('merge');
        if (result.kind === 'merge') {
          expect(result.parents).toHaveLength(2);
        }
      });
    });
  });

  describe("Given an ancestor target + fastForward='allow'", () => {
    describe('When merge', () => {
      it('Then it fast-forwards (no merge commit)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const second = await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', fastForward: 'allow' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        if (result.kind === 'fast-forward') {
          expect(result.id).toBe(second.id);
        }
      });
    });
  });

  describe('Given an ancestor target + fastForward omitted', () => {
    describe('When merge', () => {
      it('Then it fast-forwards by default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const second = await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        if (result.kind === 'fast-forward') {
          expect(result.id).toBe(second.id);
        }
      });
    });
  });

  describe("Given a fast-forwardable target + fastForward='only'", () => {
    describe('When merge', () => {
      it('Then it fast-forwards (does not over-refuse)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const second = await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', fastForward: 'only' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        if (result.kind === 'fast-forward') {
          expect(result.id).toBe(second.id);
        }
      });
    });
  });

  describe('Given diverged histories with non-conflicting paths', () => {
    describe('When merge', () => {
      it('Then commit tree contains both sides files (no add required)', async () => {
        // Arrange — base has a.txt. Feature adds b.txt. Main adds c.txt.
        // After merging feature into main, the merge commit's tree must
        // contain BOTH b.txt AND c.txt (clean three-way merge result),
        // NOT just main's tree.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        // Note: checkout to main reverts the working tree, so b.txt is gone here.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        await commit(ctx, { message: 'on-main', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — the merge commit's tree contains a.txt + b.txt + c.txt.
        expect(result.kind).toBe('merge');
        if (result.kind !== 'merge') throw new Error('expected merge kind');
        const mergeCommit = await readObject(ctx, result.id);
        if (mergeCommit.type !== 'commit') throw new Error('not a commit');
        const mergedTree = (await readObject(ctx, mergeCommit.data.tree)) as Tree;
        const names = mergedTree.entries.map((e) => e.name).sort();
        expect(names).toEqual(['a.txt', 'b.txt', 'c.txt']);
      });
    });
  });

  describe('Given a clean true-merge with a theirs-only add', () => {
    describe('When merge', () => {
      it('Then the working tree and index gain the added file', async () => {
        // Arrange — base f.txt; ours +a.txt; theirs +m.txt (disjoint → clean).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'base\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm\n');
        await add(ctx, ['m.txt']);
        await commit(ctx, { message: 'theirs-add', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a\n');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'ours-add', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert — m.txt reaches both the working tree and the index.
        expect(result.kind).toBe('merge');
        const onDisk = await ctx.fs.exists(`${ctx.layout.workDir}/m.txt`);
        const indexPaths = (await readIndex(ctx)).entries.map((e) => e.path).sort();
        expect(onDisk).toBe(true);
        expect(indexPaths).toEqual(['a.txt', 'f.txt', 'm.txt']);
      });
    });
  });

  describe('Given a clean true-merge with a theirs-side edit', () => {
    describe('When merge', () => {
      it('Then the working file holds the merged bytes', async () => {
        // Arrange — base 3-line file; ours edits line1; theirs edits line3.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'line1\nline2\nline3\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'line1\nline2\nTHEIRS\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'OURS\nline2\nline3\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'ours-edit', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert — the working file carries both edits.
        expect(result.kind).toBe('merge');
        const onDisk = await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`);
        expect(onDisk).toBe('OURS\nline2\nTHEIRS\n');
      });
    });
  });

  describe('Given a clean true-merge where theirs deletes a file', () => {
    describe('When merge', () => {
      it('Then the working file is removed and the index drops it', async () => {
        // Arrange — base a.txt + b.txt; theirs deletes a.txt; ours touches c.txt.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b\n');
        await add(ctx, ['a.txt', 'b.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        const { rm } = await import('../../../../src/application/commands/rm.js');
        await rm(ctx, ['a.txt']);
        await commit(ctx, { message: 'theirs-delete', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c\n');
        await add(ctx, ['c.txt']);
        await commit(ctx, { message: 'ours-add', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert — a.txt is gone from disk and the index.
        expect(result.kind).toBe('merge');
        const onDisk = await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`);
        const indexPaths = (await readIndex(ctx)).entries.map((e) => e.path).sort();
        expect(onDisk).toBe(false);
        expect(indexPaths).toEqual(['b.txt', 'c.txt']);
      });
    });
  });

  describe('Given a tracked file the merge would overwrite is locally modified', () => {
    describe('When merge', () => {
      it('Then it refuses with WORKING_TREE_DIRTY, leaving HEAD and the dirty file intact', async () => {
        // Arrange — base f.txt; ours +o.txt; theirs edits f.txt → clean true-merge
        // that would overwrite f.txt. Drift the working f.txt before merging.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'base\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'theirs\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/o.txt`, 'o\n');
        await add(ctx, ['o.txt']);
        const oursTip = await commit(ctx, { message: 'ours-add', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'DIRTY\n');

        // Act
        let error: unknown;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          error = caught;
        }

        // Assert — WORKING_TREE_DIRTY on f.txt; HEAD and the dirty bytes untouched.
        expect(error).toBeInstanceOf(TsgitError);
        const data = (error as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.localChanges).toContain('f.txt');
          expect(data.untracked).toEqual([]);
        }
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(oursTip.id);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt`)).toBe('DIRTY\n');
      });
    });
  });

  describe.each([
    ['clashes on another path', true],
    ['merges cleanly', false],
  ] as const)(
    'Given theirs deletes a/x, a was swapped for a symlink to real and the merge %s',
    (_title, conflicting) => {
      describe('When merge', () => {
        it('Then it refuses beyond the symbolic link on a/x before any ref, index or work-tree write', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const root = ctx.layout.workDir;
          await ctx.fs.writeUtf8(`${root}/b`, 'base\n');
          await ctx.fs.writeUtf8(`${root}/a/x`, 'x\n');
          await add(ctx, ['b', 'a/x']);
          await commit(ctx, { message: 'base', author });
          await branchCreate(ctx, { name: 'theirs' });
          await checkout(ctx, { rev: 'theirs' });
          const { rm } = await import('../../../../src/application/commands/rm.js');
          await rm(ctx, ['a/x']);
          await ctx.fs.writeUtf8(`${root}/b`, 'theirs\n');
          await add(ctx, ['b']);
          await commit(ctx, { message: 'theirs', author });
          await checkout(ctx, { rev: 'main' });
          await ctx.fs.writeUtf8(`${root}/b`, conflicting ? 'ours\n' : 'base\n');
          await ctx.fs.writeUtf8(`${root}/c`, 'c\n');
          await add(ctx, ['b', 'c']);
          const oursTip = await commit(ctx, { message: 'ours', author });
          await ctx.fs.rm(`${root}/a/x`);
          await ctx.fs.rm(`${root}/a`);
          await ctx.fs.writeUtf8(`${root}/real/x`, 'x\n');
          await ctx.fs.writeUtf8(`${root}/real/survivor`, 'k\n');
          await ctx.fs.symlink('real', `${root}/a`);
          const indexBefore = await readIndex(ctx);

          // Act
          let error: unknown;
          try {
            await mergeRun(ctx, { rev: 'theirs', author });
          } catch (caught) {
            error = caught;
          }

          // Assert
          expect((error as TsgitError).data).toEqual({
            code: 'PATHSPEC_BEYOND_SYMLINK',
            path: 'a/x',
          });
          expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(oursTip.id);
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
          expect(await ctx.fs.readUtf8(`${root}/b`)).toBe(conflicting ? 'ours\n' : 'base\n');
          expect(await ctx.fs.readlink(`${root}/a`)).toBe('real');
          expect(await ctx.fs.readUtf8(`${root}/real/x`)).toBe('x\n');
          expect(await ctx.fs.readUtf8(`${root}/real/survivor`)).toBe('k\n');
          expect(await readIndex(ctx)).toEqual(indexBefore);
        });
      });
    },
  );

  describe('Given an untracked file clashes with a theirs-only add', () => {
    describe('When merge', () => {
      it('Then it refuses with WORKING_TREE_DIRTY, leaving HEAD and the untracked file intact', async () => {
        // Arrange — base f.txt; ours +o.txt; theirs +m.txt. Pre-write an untracked
        // m.txt the theirs-only add would clobber.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'base\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'theirs-m\n');
        await add(ctx, ['m.txt']);
        await commit(ctx, { message: 'theirs-add', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/o.txt`, 'o\n');
        await add(ctx, ['o.txt']);
        const oursTip = await commit(ctx, { message: 'ours-add', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'untracked\n');

        // Act
        let error: unknown;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          error = caught;
        }

        // Assert — WORKING_TREE_DIRTY on m.txt; HEAD and the untracked bytes untouched.
        expect(error).toBeInstanceOf(TsgitError);
        const data = (error as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.untracked).toContain('m.txt');
          expect(data.localChanges).toEqual([]);
        }
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(oursTip.id);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/m.txt`)).toBe('untracked\n');
      });
    });
  });

  describe('Given a dirty-worktree merge refusal acquired the index lock', () => {
    describe('When a later index operation runs', () => {
      it('Then the lock was released so the operation is not blocked', async () => {
        // Arrange — a clean true-merge that would overwrite f.txt, drifted so it refuses.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'base\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'theirs\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/o.txt`, 'o\n');
        await add(ctx, ['o.txt']);
        await commit(ctx, { message: 'ours-add', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'DIRTY\n');
        let refused = false;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          refused =
            (caught as { readonly data?: { readonly code?: string } }).data?.code ===
            'WORKING_TREE_DIRTY';
        }
        expect(refused).toBe(true);

        // Act — a follow-up op that re-acquires the index lock; a leaked lock
        // would surface as RESOURCE_LOCKED here.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/q.txt`, 'q\n');
        await add(ctx, ['q.txt']);

        // Assert — the add succeeded, so the refused merge released the lock.
        const indexPaths = (await readIndex(ctx)).entries.map((e) => e.path).sort();
        expect(indexPaths).toContain('q.txt');
      });
    });
  });

  describe('Given a tracked file the conflicting merge would overwrite is locally modified', () => {
    describe('When merge', () => {
      it('Then it refuses with WORKING_TREE_DIRTY, leaving HEAD and the dirty file intact with no MERGE_HEAD', async () => {
        // Arrange — base file.txt; both sides change the SAME line → content
        // conflict. Drift the working file.txt before merging.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nb\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nY\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nX\nc\n');
        await add(ctx, ['file.txt']);
        const oursTip = await commit(ctx, { message: 'ours-edit', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nDIRTY-LOCAL\nc\n');

        // Act
        let error: unknown;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          error = caught;
        }

        // Assert — WORKING_TREE_DIRTY on file.txt; HEAD, dirty bytes, no MERGE_HEAD.
        expect(error).toBeInstanceOf(TsgitError);
        const data = (error as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.localChanges).toContain('file.txt');
          expect(data.untracked).toEqual([]);
        }
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(oursTip.id);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`)).toBe('a\nDIRTY-LOCAL\nc\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a conflicting-merge tracked-dirty refusal acquired the index lock', () => {
    describe('When a later index operation runs', () => {
      it('Then the lock was released so the operation is not blocked', async () => {
        // Arrange — a content conflict on file.txt, drifted so it refuses.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nb\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nY\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nX\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'ours-edit', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nDIRTY-LOCAL\nc\n');
        let refused = false;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          refused =
            (caught as { readonly data?: { readonly code?: string } }).data?.code ===
            'WORKING_TREE_DIRTY';
        }
        expect(refused).toBe(true);

        // Act — a follow-up op that re-acquires the index lock; a leaked lock
        // would surface as RESOURCE_LOCKED here.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/q.txt`, 'q\n');
        await add(ctx, ['q.txt']);

        // Assert — the add succeeded, so the refused merge released the lock.
        const indexPaths = (await readIndex(ctx)).entries.map((e) => e.path).sort();
        expect(indexPaths).toContain('q.txt');
      });
    });
  });

  describe('Given only a tracked-dirty conflict path (untracked guard branch quiet)', () => {
    describe('When merge', () => {
      it('Then it refuses with the path in localChanges and untracked empty', async () => {
        // Arrange — single content conflict on file.txt, drifted dirty; nothing
        // else the merge touches is squatted.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nb\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nY\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nX\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'ours-edit', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nDIRTY-LOCAL\nc\n');

        // Act
        let error: unknown;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          error = caught;
        }

        // Assert — localChanges carries file.txt; untracked is empty.
        const data = (error as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.localChanges).toEqual(['file.txt']);
          expect(data.untracked).toEqual([]);
        }
      });
    });
  });

  describe('Given only an untracked file squatting a theirs-only add during a conflicting merge', () => {
    describe('When merge', () => {
      it('Then it refuses with the path in untracked and localChanges empty', async () => {
        // Arrange — file.txt conflicts (both sides change), theirs also adds
        // m.txt; an untracked m.txt squats it. file.txt is NOT drifted, so only
        // the untracked branch fires.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nb\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nY\nc\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'theirs-m\n');
        await add(ctx, ['file.txt', 'm.txt']);
        await commit(ctx, { message: 'theirs-edit-and-add', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nX\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'ours-edit', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'untracked\n');

        // Act
        let error: unknown;
        try {
          await mergeRun(ctx, { rev: 'theirs', author });
        } catch (caught) {
          error = caught;
        }

        // Assert — untracked carries m.txt; localChanges is empty.
        const data = (error as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.untracked).toEqual(['m.txt']);
          expect(data.localChanges).toEqual([]);
        }
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/m.txt`)).toBe('untracked\n');
      });
    });
  });

  describe('Given a dirty file the conflicting merge does not touch', () => {
    describe('When merge', () => {
      it('Then it does not refuse, the conflict materialises and MERGE_HEAD is written', async () => {
        // Arrange — file.txt conflicts; untouched.txt exists on both sides
        // unchanged and is drifted dirty. The guard must NOT fire on it (M3).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nb\nc\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/untouched.txt`, 'keep\n');
        await add(ctx, ['file.txt', 'untouched.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nY\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'theirs-edit', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nX\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'ours-edit', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/untouched.txt`, 'DRIFTED\n');

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert — the guard does not over-fire: the conflict materialises and
        // MERGE_HEAD is written (the untouched path is outside changedPaths),
        // and the dirty bytes at the untouched path survive untouched.
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/untouched.txt`)).toBe('DRIFTED\n');
      });
    });
  });

  describe('Given theirs deletes the .gitattributes that ours carries and a path conflicts', () => {
    describe('When merge', () => {
      it('Then the siblings are written without the deleted attributes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const work = (name: string) => `${ctx.layout.workDir}/${name}`;
        await ctx.fs.writeUtf8(work('.gitattributes'), '* eol=crlf\n');
        for (const name of ['-f', 'f']) await ctx.fs.writeUtf8(work(name), 'a\nb\nc\n');
        await ctx.fs.writeUtf8(work('c'), 'x\n');
        await add(ctx, ['.gitattributes', '-f', 'f', 'c']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await rm(ctx, ['.gitattributes']);
        for (const name of ['-f', 'f']) await ctx.fs.writeUtf8(work(name), 'a\nb\nC\n');
        await ctx.fs.writeUtf8(work('c'), 't\n');
        await add(ctx, ['-f', 'f', 'c']);
        await commit(ctx, { message: 'side', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work('c'), 'o\n');
        await add(ctx, ['c']);
        await commit(ctx, { message: 'ours', author });

        const realRm = ctx.fs.rm.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'rm').mockImplementation(async (path) => {
          if (path.endsWith('.gitattributes'))
            await new Promise((resolve) => setTimeout(resolve, 20));
          return realRm(path);
        });

        // Act
        const result = await mergeRun(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(work('f'))).toBe('a\nb\nC\n');
        expect(await ctx.fs.readUtf8(work('-f'))).toBe('a\nb\nC\n');
      });
    });
  });

  describe('Given a non-overlapping content change to the same file on each side', () => {
    describe('When merge', () => {
      it('Then merged content combines both edits', async () => {
        // Arrange — base file has 3 lines. Each side modifies a different line.
        // mergeContent should produce a clean merge with both edits.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'line1\nline2\nline3\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'line1\nline2\nFEATURE\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\nline2\nline3\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-main', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — merged content combines both line edits.
        expect(result.kind).toBe('merge');
        if (result.kind !== 'merge') throw new Error('expected merge kind');
        const mergeCommit = await readObject(ctx, result.id);
        if (mergeCommit.type !== 'commit') throw new Error('not a commit');
        const mergedTree = (await readObject(ctx, mergeCommit.data.tree)) as Tree;
        const fileEntry = mergedTree.entries.find((e) => e.name === 'file.txt');
        expect(fileEntry).toBeDefined();
        const blob = await readBlob(ctx, fileEntry?.id as ObjectId);
        const content = new TextDecoder().decode(blob.content);
        expect(content).toBe('MAIN\nline2\nFEATURE\n');
      });
    });
  });

  describe('Given an AUTO_MERGE that holds no object id', () => {
    /** base → feature edits `feature.txt` (and `file.txt` when `conflicting`), main edits `file.txt`. */
    const diverged = async (conflicting: boolean): Promise<Context> => {
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'shared\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/feature.txt`, 'one\n');
      await add(ctx, ['file.txt', 'feature.txt']);
      await commit(ctx, { message: 'base', author });
      await branchCreate(ctx, { name: 'feature' });
      await checkout(ctx, { rev: 'feature' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/feature.txt`, 'two\n');
      if (conflicting) await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE\n');
      await add(ctx, ['file.txt', 'feature.txt']);
      await commit(ctx, { message: 'on-feature', author });
      await checkout(ctx, { rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
      await add(ctx, ['file.txt']);
      await commit(ctx, { message: 'on-main', author });
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, 'garbage\n');
      return ctx;
    };

    const refusal = async (ctx: Context): Promise<unknown> => {
      try {
        await mergeRun(ctx, { rev: 'feature', author });
      } catch (error) {
        return error;
      }
      return undefined;
    };

    describe.each([
      { label: 'conflicting', conflicting: true },
      { label: 'clean', conflicting: false },
    ])('When a $label ort merge runs', ({ conflicting }) => {
      it('Then it refuses with INVALID_REF before the merge touches the working tree or MERGE_HEAD', async () => {
        // Arrange
        const ctx = await diverged(conflicting);
        const head = await resolveRef(ctx, 'HEAD' as RefName);

        // Act
        const result = await refusal(ctx);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'INVALID_REF',
          reason: 'AUTO_MERGE is broken',
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/feature.txt`)).toBe('one\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe('garbage\n');
      });
    });
  });

  describe('Given a clean ort merge, When it stops before committing', () => {
    it('Then AUTO_MERGE names the merged tree the index holds', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a\n');
      await add(ctx, ['a.txt']);
      await commit(ctx, { message: 'base', author });
      await branchCreate(ctx, { name: 'feature' });
      await checkout(ctx, { rev: 'feature' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b\n');
      await add(ctx, ['b.txt']);
      await commit(ctx, { message: 'on-feature', author });
      await checkout(ctx, { rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c\n');
      await add(ctx, ['c.txt']);
      await commit(ctx, { message: 'on-main', author });
      const sut = mergeRun;

      // Act
      await sut(ctx, { rev: 'feature', author, commit: false });

      // Assert
      const expected = await synthesizeTreeFromIndex(ctx, (await readIndex(ctx)).entries);
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(`${expected}\n`);
    });
  });

  describe('Given conflicting modifications to the same file, When merge stops on them', () => {
    it("Then AUTO_MERGE names a tree holding the conflicted file's marked bytes", async () => {
      // Arrange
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
      const sut = mergeRun;

      // Act
      await sut(ctx, { rev: 'feature', author });

      // Assert
      const tree = (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).trim() as ObjectId;
      const object = await readObject(ctx, tree);
      if (object.type !== 'tree') throw new Error('AUTO_MERGE must name a tree');
      const [entry] = object.entries;
      if (entry === undefined) throw new Error('expected one entry');
      const blob = await readObject(ctx, entry.id);
      if (blob.type !== 'blob') throw new Error('expected a blob');
      expect(new TextDecoder().decode(blob.content)).toBe(
        await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`),
      );
    });
  });

  describe('Given conflicting modifications to the same file', () => {
    describe('When merge runs', () => {
      it('Then returns kind=conflict with the conflicting path and HEAD does NOT advance', async () => {
        // Arrange — same file, divergent content on the same lines.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'shared\n');
        await add(ctx, ['file.txt']);
        const baseCommit = await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE-CHANGE\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN-CHANGE\n');
        await add(ctx, ['file.txt']);
        const mainTip = await commit(ctx, { message: 'on-main', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — kind='conflict' with path + type + heads.
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict kind');
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.path).toBe('file.txt');
        expect(result.conflicts[0]?.type).toBe('content');
        expect(result.origHead).toBe(mainTip.id);
        expect(result.mergeHead).not.toBe(baseCommit.id); // points at the feature tip

        // Also confirm HEAD did NOT advance (the conflicting merge must not commit).
        const main = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const mainHeadCommit = await readObject(ctx, main);
        if (mainHeadCommit.type !== 'commit') throw new Error('not a commit');
        expect(mainHeadCommit.data.message).toBe('on-main\n'); // still pre-merge tip
        expect(mainHeadCommit.data.parents).toHaveLength(1); // not a merge commit
      });
    });
  });

  describe('Given core.autocrlf true and a conflicting merge beside a cleanly merged file', () => {
    const conflictedUnderAutocrlf = async () => {
      const ctx = createMemoryContext();
      await init(ctx);
      const config = `${ctx.layout.gitDir}/config`;
      await ctx.fs.writeUtf8(config, `${await ctx.fs.readUtf8(config)}[core]\n\tautocrlf = true\n`);
      invalidateConfigCache(ctx);
      const save = async (c: string, m: string): Promise<void> => {
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, c);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, m);
        await add(ctx, ['c.txt', 'm.txt']);
      };
      await save('a\r\nb\r\n', 'a\r\nb\r\nc\r\n');
      await commit(ctx, { message: 'base', author });
      await branchCreate(ctx, { name: 'feature' });
      await checkout(ctx, { rev: 'feature' });
      await save('x\r\nb\r\n', 'a\r\nb\r\ny\r\n');
      await commit(ctx, { message: 'on-feature', author });
      await checkout(ctx, { rev: 'main' });
      await save('y\r\nb\r\n', 'x\r\nb\r\nc\r\n');
      await commit(ctx, { message: 'on-main', author });
      return ctx;
    };

    describe('When merge runs', () => {
      it('Then the conflict markers and lines are CRLF in the worktree', async () => {
        // Arrange
        const ctx = await conflictedUnderAutocrlf();

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/c.txt`)).toBe(
          '<<<<<<< HEAD\r\ny\r\n=======\r\nx\r\n>>>>>>> feature\r\nb\r\n',
        );
      });

      it('Then the merged file is CRLF in the worktree', async () => {
        // Arrange
        const ctx = await conflictedUnderAutocrlf();

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/m.txt`)).toBe('x\r\nb\r\ny\r\n');
      });
    });
  });

  describe('Given a merge where one side deletes a file the other unchanged', () => {
    describe('When merge', () => {
      it('Then the merged tree omits the deleted file', async () => {
        // Arrange — base has a.txt + b.txt. Feature deletes a.txt. Main is
        // unchanged. The merge result should have b.txt only — exercising
        // the resolved-deleted branch of collectLeaves.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['a.txt', 'b.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        // Remove a.txt by re-staging an empty list — use rm command surface.
        const { rm } = await import('../../../../src/application/commands/rm.js');
        await rm(ctx, ['a.txt']);
        await commit(ctx, { message: 'feature-delete', author });
        await checkout(ctx, { rev: 'main' });
        // Advance main without touching a.txt or b.txt so they're force-unchanged.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        await commit(ctx, { message: 'on-main', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — merged tree has b.txt (unchanged) + c.txt (added on main),
        // but a.txt is GONE (resolved-deleted on feature's side).
        expect(result.kind).toBe('merge');
        if (result.kind !== 'merge') throw new Error('expected merge kind');
        const mergeCommit = await readObject(ctx, result.id);
        if (mergeCommit.type !== 'commit') throw new Error('not a commit');
        const mergedTree = (await readObject(ctx, mergeCommit.data.tree)) as Tree;
        const names = mergedTree.entries.map((e) => e.name).sort();
        expect(names).toEqual(['b.txt', 'c.txt']);
      });
    });
  });

  describe('Given a clean merge with multiple top-level subdirectories on each side', () => {
    describe('When merge', () => {
      it('Then writeNestedTree resolves all subdirs in parallel and produces correct nested trees', async () => {
        // Arrange — feature and main each add files under DIFFERENT top-level
        // directories. The merged root must have >= 2 top-level subdirs so
        // the root-level Promise.all over `subdirs` is genuinely exercised
        // with multi-element parallelism (a mutation swapping Promise.all
        // for a serial for-await loop would survive single-subdir test).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/base.ts`, 'base');
        await add(ctx, ['src/base.ts']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/feature/a.ts`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/lib/x.ts`, 'x');
        await add(ctx, ['src/feature/a.ts', 'lib/x.ts']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/main/b.ts`, 'b');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/pkg/y.ts`, 'y');
        await add(ctx, ['src/main/b.ts', 'pkg/y.ts']);
        await commit(ctx, { message: 'on-main', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — merged root has THREE top-level subdirs: src, lib, pkg.
        expect(result.kind).toBe('merge');
        if (result.kind !== 'merge') throw new Error('expected merge kind');
        const mergeCommit = await readObject(ctx, result.id);
        if (mergeCommit.type !== 'commit') throw new Error('not a commit');
        const root = (await readObject(ctx, mergeCommit.data.tree)) as Tree;
        const rootNames = root.entries.map((e) => e.name).sort();
        expect(rootNames).toEqual(['lib', 'pkg', 'src']);
        // And src/ has feature/ + main/ + base.ts — nested depth-2 parallelism.
        const srcEntry = root.entries.find((e) => e.name === 'src');
        if (srcEntry === undefined) throw new Error('expected src entry');
        const src = (await readObject(ctx, srcEntry.id)) as Tree;
        const srcNames = src.entries.map((e) => e.name).sort();
        expect(srcNames).toEqual(['base.ts', 'feature', 'main']);
      });
    });
  });

  describe('Given unrelated histories sharing a path with divergent content', () => {
    describe('When merge', () => {
      it('Then add-add conflict surfaces (proves baseFlat is undefined, not silently substituted)', async () => {
        // Arrange — both unrelated roots write `shared.txt` with DIFFERENT
        // content. With `baseFlat = undefined` (the correct behaviour for
        // unrelated histories), `mergeTrees` falls into `resolveAddAdd`
        // which fires `add-add` conflict for divergent entries — exactly
        // what we want to assert.
        //
        // If a mutation substituted ourTree (or theirTree) as a stand-in for
        // baseFlat, the path would match the substituted "base" on one side,
        // resolve via the `oneSideAbsent / unchanged` path, and produce a
        // silent clean merge. So asserting the conflict throw discriminates
        // the `undefined` branch from any "silent substitution" mutation.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/shared.txt`, 'main-version\n');
        await add(ctx, ['shared.txt']);
        await commit(ctx, { message: 'main-root', author });

        // Build an unrelated commit chain with a divergent shared.txt.
        const { writeObject } = await import(
          '../../../../src/application/primitives/write-object.js'
        );
        const { writeTree } = await import('../../../../src/application/primitives/write-tree.js');
        const { createCommit } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const { FILE_MODE } = await import('../../../../src/domain/objects/file-mode.js');
        const otherBlobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('unrelated-version\n'),
          id: '' as ObjectId,
        });
        const otherTreeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'shared.txt' as never, otherBlobId),
        ]);
        const otherCommitId = await createCommit(ctx, {
          tree: otherTreeId,
          parents: [],
          author,
          committer: author,
          message: 'unrelated-root',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/unrelated' as RefName, otherCommitId, {
          reflogMessage: 'branch: Created from seed',
        });

        // Act
        const result = await mergeRun(ctx, {
          rev: 'unrelated',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert — kind='conflict' with add-add for shared.txt.
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict kind');
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.path).toBe('shared.txt');
        expect(result.conflicts[0]?.type).toBe('add-add');
      });
    });
  });

  describe("Given diverged histories + fastForward='only'", () => {
    describe('When merge', () => {
      it('Then throws NON_FAST_FORWARD carrying the ref + both tips', async () => {
        // Arrange — diverge: both branches advance from a common base.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const featureTip = await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        const mainTip = await commit(ctx, { message: 'on-main', author });

        // Act
        let caught: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature', fastForward: 'only' });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (
          caught as { data?: { code?: string; ref?: string; local?: string; remote?: string } }
        )?.data;
        expect(data?.code).toBe('NON_FAST_FORWARD');
        expect(data?.ref).toBe('refs/heads/main');
        expect(data?.local).toBe(mainTip.id);
        expect(data?.remote).toBe(featureTip.id);
      });
    });
  });
});

describe('merge under leftover operation markers', () => {
  const seedDivergent = async (ctx: ReturnType<typeof createMemoryContext>): Promise<ObjectId> => {
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a\n');
    await add(ctx, ['a.txt']);
    await commit(ctx, { message: 'a', author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b\n');
    await add(ctx, ['b.txt']);
    const featureTip = await commit(ctx, { message: 'b', author });
    await checkout(ctx, { rev: 'main' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c\n');
    await add(ctx, ['c.txt']);
    await commit(ctx, { message: 'c', author });
    return featureTip.id;
  };

  describe('Given a clean index and REVERT_HEAD', () => {
    describe('When merge runs', () => {
      it('Then it merges and REVERT_HEAD stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const featureTip = await seedDivergent(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/REVERT_HEAD`, `${featureTip}\n`);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('merge');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REVERT_HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a rebase-merge directory', () => {
    describe('When merge runs', () => {
      it('Then it merges and the directory stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedDivergent(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/head-name`, 'refs/heads/main\n');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('merge');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/head-name`)).toBe(true);
      });
    });
  });
});

describe('merge.4b conflict persistence', () => {
  const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
    } catch (err) {
      return (err as { data?: unknown }).data;
    }
    return 'returned';
  };

  const setupConflictingMerge = async (
    ctx: ReturnType<typeof createMemoryContext>,
  ): Promise<{ readonly preMergeMain: ObjectId; readonly featureTip: ObjectId }> => {
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'base\n');
    await add(ctx, ['file.txt']);
    await commit(ctx, { message: 'base', author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE\n');
    await add(ctx, ['file.txt']);
    const featureTip = await commit(ctx, { message: 'on-feature', author });
    await checkout(ctx, { rev: 'main' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
    await add(ctx, ['file.txt']);
    const mainTip = await commit(ctx, { message: 'on-main', author });
    return { preMergeMain: mainTip.id, featureTip: featureTip.id };
  };

  describe('Given a content conflict beside a path both sides edit in different hunks', () => {
    describe('When merge runs', () => {
      it('Then the line-merged path is staged at stage 0 with its merged blob', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const commitBoth = async (conflicting: string, merged: string, message: string) => {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, conflicting);
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/merged.txt`, merged);
          await add(ctx, ['file.txt', 'merged.txt']);
          await commit(ctx, { message, author });
        };
        await init(ctx);
        await commitBoth('base\n', 'a\nb\nc\n', 'base');
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await commitBoth('FEATURE\n', 'a\nb\nC\n', 'on-feature');
        await checkout(ctx, { rev: 'main' });
        await commitBoth('MAIN\n', 'A\nb\nc\n', 'on-main');
        const mergedId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('A\nb\nC\n'),
          id: '' as ObjectId,
        });

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        const result = (await readIndex(ctx)).entries.find((e) => e.path === 'merged.txt');
        expect(result?.flags.stage).toBe(0);
        expect(result?.id).toBe(mergedId);
      });
    });
  });

  describe('Given a content conflict', () => {
    describe('When merge runs', () => {
      it('Then the working-tree file contains the <<<<<<< / ======= / >>>>>>> marker block', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`);
        expect(result).toContain('<<<<<<<');
        expect(result).toContain('=======');
        expect(result).toContain('>>>>>>>');
        expect(result).toContain('MAIN');
        expect(result).toContain('FEATURE');
      });
      it('Then the open marker is labelled HEAD and the close marker the merged rev', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`);
        expect(result).toContain('<<<<<<< HEAD\n');
        expect(result).toContain('>>>>>>> feature\n');
      });
      it('Then .git/MERGE_HEAD records the target tip id', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { featureTip } = await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert — exact content (id + LF), kills mutants that drop LF or
        // record the wrong id.
        const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`);
        expect(result).toBe(`${featureTip}\n`);
      });
      it('Then .git/ORIG_HEAD records the pre-merge HEAD id', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { preMergeMain } = await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`);
        expect(result).toBe(`${preMergeMain}\n`);
      });
      it('Then the index has stage-1, stage-2, and stage-3 entries for the conflicting path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const result = await readIndex(ctx);
        const fileEntries = result.entries.filter((e) => e.path === 'file.txt');
        const stages = fileEntries.map((e) => e.flags.stage).sort();
        expect(stages).toEqual([1, 2, 3]);
      });
    });
    describe('When merge runs with a message', () => {
      it('Then .git/MERGE_MSG records the message, then the conflicted paths block', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author, message: 'Merge feature into main' });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
        expect(result).toBe('Merge feature into main\n\n# Conflicts:\n#\tfile.txt\n');
      });
    });
  });

  describe('Given a conflicting merge whose caller message holds a lone surrogate', () => {
    describe('When merge runs', () => {
      it('Then .git/MERGE_MSG holds the byte the surrogate spells', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author, message: 'msg \uDCFF end' });

        // Assert
        const result = await ctx.fs.read(`${ctx.layout.gitDir}/MERGE_MSG`);
        expect(result.includes(0xff)).toBe(true);
        expect(Buffer.from(result).toString('latin1').startsWith('msg \xFF end\n')).toBe(true);
      });
    });
  });

  describe('Given a conflicting merge with a clean theirs-only-changed sibling path', () => {
    describe('When merge runs', () => {
      it('Then the clean sibling is materialised in the working tree with theirs content', async () => {
        // Arrange — file.txt conflicts (both sides change it); clean.txt is
        // changed by theirs ONLY and is NOT dirty in the working tree (ours
        // never touched it, so it still holds the base bytes). The conflict
        // writer must still materialise this clean, theirs-only-changed path.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nb\nc\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/clean.txt`, 'base-clean\n');
        await add(ctx, ['file.txt', 'clean.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nY\nc\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/clean.txt`, 'THEIRS-CLEAN\n');
        await add(ctx, ['file.txt', 'clean.txt']);
        await commit(ctx, { message: 'theirs-edit-both', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'a\nX\nc\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'ours-edit-file-only', author });

        // Act — conflicting merge: file.txt conflicts, clean.txt resolves to theirs.
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert — the merge conflicts on file.txt yet the clean, theirs-only
        // sibling is written to the working tree with theirs bytes (the base
        // bytes are gone). Under a neutered conflict-writer filter the sibling
        // would still read 'base-clean\n'.
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/clean.txt`)).toBe('THEIRS-CLEAN\n');
      });
    });
  });

  describe('Given a resolved content conflict', () => {
    describe('When add + commit run', () => {
      it('Then a merge commit is created with two parents (origHead + mergeHead)', async () => {
        // Arrange — merge produces conflict; user resolves by overwriting the
        // file and running add + commit. The resulting commit must have
        // parents=[preMergeMain, featureTip].
        const ctx = createMemoryContext();
        const { preMergeMain, featureTip } = await setupConflictingMerge(ctx);
        await mergeRun(ctx, { rev: 'feature', author });

        // Act — manual resolution.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'RESOLVED\n');
        await add(ctx, ['file.txt']);
        const result = await commit(ctx, { message: 'resolved merge', author });

        // Assert — two parents in the right order.
        expect(result.parents).toEqual([preMergeMain, featureTip]);

        // Verify the merge-state markers were cleared (recovery aid ORIG_HEAD
        // remains; MERGE_HEAD and MERGE_MSG are gone).
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a conflicting merge already in progress', () => {
    describe('When merge is called again', () => {
      it('Then throws WORKING_TREE_DIRTY naming the unmerged path, not OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);
        await mergeRun(ctx, { rev: 'feature', author });

        // Act
        const caught = await refusalOf(() => mergeRun(ctx, { rev: 'feature', author }));

        // Assert
        expect(caught).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['file.txt'],
          untracked: [],
        });
      });
    });
  });

  describe('Given a clean index and MERGE_HEAD', () => {
    describe('When merge runs', () => {
      it('Then it still throws OPERATION_IN_PROGRESS for the merge', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'a'.repeat(40)}\n`);

        // Act
        const caught = await refusalOf(() => mergeRun(ctx, { rev: 'feature', author }));

        // Assert
        expect(caught).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'merge' });
      });
    });
  });

  describe('Given an unmerged index and no marker', () => {
    const MARKERS = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'] as const;
    const REFUSAL = { code: 'WORKING_TREE_DIRTY', localChanges: ['file.txt'], untracked: [] };

    const commitOn = async (
      ctx: ReturnType<typeof createMemoryContext>,
      branch: string,
      startPoint: string,
      file: string,
    ): Promise<void> => {
      await branchCreate(ctx, { name: branch, startPoint });
      await checkout(ctx, { rev: branch });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${file}`, `${branch}\n`);
      await add(ctx, [file]);
      await commit(ctx, { message: branch, author });
      await checkout(ctx, { rev: 'main' });
    };

    const stopWithoutMarker = async (
      ctx: ReturnType<typeof createMemoryContext>,
      prepare: (ctx: ReturnType<typeof createMemoryContext>) => Promise<void> = async () => {},
    ): Promise<void> => {
      await setupConflictingMerge(ctx);
      await prepare(ctx);
      await mergeRun(ctx, { rev: 'feature', author });
      for (const marker of MARKERS) await ctx.fs.rm(`${ctx.layout.gitDir}/${marker}`);
    };

    const survivors = async (ctx: ReturnType<typeof createMemoryContext>) => ({
      stages: await stagesOf(ctx),
      text: await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`),
      origHead: await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`),
      autoMerge: await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`),
      head: await resolveRef(ctx, 'HEAD' as RefName),
    });

    describe('When a true merge runs', () => {
      it('Then it refuses and the file, its stages, ORIG_HEAD and AUTO_MERGE are as before', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await stopWithoutMarker(ctx, (c) => commitOn(c, 'side', 'main~1', 'other.txt'));
        const before = await survivors(ctx);

        // Act
        const caught = await refusalOf(() => mergeRun(ctx, { rev: 'side', author }));

        // Assert
        expect(caught).toEqual(REFUSAL);
        expect(await survivors(ctx)).toEqual(before);
      });
    });

    describe('When the target is a fast-forward', () => {
      it('Then it refuses and HEAD does not move', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await stopWithoutMarker(ctx, (c) => commitOn(c, 'ahead', 'main', 'ahead.txt'));
        const before = await survivors(ctx);

        // Act
        const caught = await refusalOf(() => mergeRun(ctx, { rev: 'ahead', author }));

        // Assert
        expect(caught).toEqual(REFUSAL);
        expect(await survivors(ctx)).toEqual(before);
      });
    });

    describe('When the target is already merged', () => {
      it('Then it refuses instead of reporting up-to-date', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await stopWithoutMarker(ctx);
        const before = await survivors(ctx);

        // Act
        const caught = await refusalOf(() => mergeRun(ctx, { rev: 'HEAD~1', author }));

        // Assert
        expect(caught).toEqual(REFUSAL);
        expect(await survivors(ctx)).toEqual(before);
      });
    });

    describe('When the options are squash and no fast-forward', () => {
      it('Then it refuses over the unmerged file, not over the incompatible options', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await stopWithoutMarker(ctx);

        // Act
        const caught = await refusalOf(() =>
          mergeRun(ctx, { rev: 'feature', squash: true, fastForward: 'never', author }),
        );

        // Assert
        expect(caught).toEqual(REFUSAL);
      });
    });
  });

  describe('Given an unmerged index', () => {
    describe('When commit runs without resolving', () => {
      it('Then throws MERGE_HAS_CONFLICTS', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);
        await mergeRun(ctx, { rev: 'feature', author });

        // Act / Assert — user tries to commit BEFORE running `add` on the
        // resolved file; the unmerged stage-1/2/3 entries remain.
        let caught: unknown;
        try {
          await commit(ctx, { message: 'cannot commit', author });
        } catch (err) {
          caught = err;
        }
        const data = (caught as { data?: { code?: string; count?: number } })?.data;
        // Assert
        expect(data?.code).toBe('MERGE_HAS_CONFLICTS');
        expect(data?.count).toBe(1);
      });
    });
  });

  describe('rejectUnsupportedConflicts (direct)', () => {
    describe.each(['rename-rename', 'rename-delete'] as const)(
      'Given a %s MergeConflict',
      (type) => {
        describe('When rejectUnsupportedConflicts is called', () => {
          it('Then it is accepted, as git stops on it', async () => {
            // Arrange
            const { rejectUnsupportedConflicts } = await import(
              '../../../../src/application/commands/merge.js'
            );
            const sut = rejectUnsupportedConflicts;

            // Act
            const result = (): void => sut([{ type, path: 'p' as never }]);

            // Assert
            expect(result).not.toThrow();
          });
        });
      },
    );

    describe('Given a %s MergeConflict', () => {
      describe('When rejectUnsupportedConflicts is called', () => {
        it.each(['gitlink'] as const)(
          'Then throws UNSUPPORTED_OPERATION with operation=merge',
          async (conflictType) => {
            // Arrange
            const { rejectUnsupportedConflicts } = await import(
              '../../../../src/application/commands/merge.js'
            );
            const conflict = {
              type: conflictType,
              path: 'sub/path.txt' as never,
            } as never;

            // Act
            let caught: unknown;
            try {
              rejectUnsupportedConflicts([conflict]);
            } catch (err) {
              caught = err;
            }

            // Assert
            const data = (
              caught as { data?: { code?: string; operation?: string; reason?: string } }
            )?.data;
            expect(data?.code).toBe('UNSUPPORTED_OPERATION');
            expect(data?.operation).toBe('merge');
            expect(data?.reason).toContain(conflictType);
            expect(data?.reason).toContain('sub/path.txt');
          },
        );
        it('Then names the decoded view of an escaped path', async () => {
          // Arrange
          const { rejectUnsupportedConflicts } = await import(
            '../../../../src/application/commands/merge.js'
          );
          const conflict = { type: 'gitlink', path: '\uDCFF.txt' as never } as never;

          // Act
          let caught: unknown;
          try {
            rejectUnsupportedConflicts([conflict]);
          } catch (err) {
            caught = err;
          }

          // Assert
          const data = (caught as { data?: { reason?: string } })?.data;
          expect(data?.reason).toContain('path=\uFFFD.txt');
          expect(data?.reason).not.toMatch(/[\uDC80-\uDCFF]/);
        });
        it.each([
          'content',
          'add-add',
          'distinct-types',
          'modify-delete',
          'type-change',
          'binary',
        ] as const)('Then does not throw (supported type)', async (conflictType) => {
          // Arrange
          const { rejectUnsupportedConflicts } = await import(
            '../../../../src/application/commands/merge.js'
          );
          const conflict = { type: conflictType, path: 'x.txt' as never } as never;

          // Act / Assert — no throw.
          expect(() => rejectUnsupportedConflicts([conflict])).not.toThrow();
        });
      });
    });

    describe('Given an empty conflicts array', () => {
      describe('When rejectUnsupportedConflicts is called', () => {
        it('Then does not throw', async () => {
          // Arrange
          const { rejectUnsupportedConflicts } = await import(
            '../../../../src/application/commands/merge.js'
          );

          // Act / Assert
          expect(() => rejectUnsupportedConflicts([])).not.toThrow();
        });
      });
    });
  });

  describe('Given a partially-resolved index (one path stage-0, another stage-1/2/3)', () => {
    describe('When commit runs', () => {
      it('Then throws MERGE_HAS_CONFLICTS reporting only the still-unmerged path', async () => {
        // Arrange — start from a multi-conflict setup, resolve ONE path, then
        // attempt to commit. Only the unresolved path should appear in the
        // error's `paths`. Kills `!==` → `===` mutations on
        // rejectUnmergedIndex's stage check, and confirms the set deduplicates
        // stage-1/2/3 entries to a single path.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-a.txt`, 'base-a\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-b.txt`, 'base-b\n');
        await add(ctx, ['file-a.txt', 'file-b.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-a.txt`, 'FEAT-A\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-b.txt`, 'FEAT-B\n');
        await add(ctx, ['file-a.txt', 'file-b.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-a.txt`, 'MAIN-A\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-b.txt`, 'MAIN-B\n');
        await add(ctx, ['file-a.txt', 'file-b.txt']);
        await commit(ctx, { message: 'on-main', author });
        await mergeRun(ctx, { rev: 'feature', author });

        // Resolve only file-a (move stage-1/2/3 to stage-0); leave file-b
        // unmerged.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file-a.txt`, 'resolved-a\n');
        await add(ctx, ['file-a.txt']);

        // Act / Assert
        let caught: unknown;
        try {
          await commit(ctx, { message: 'partial', author });
        } catch (err) {
          caught = err;
        }
        const data = (
          caught as { data?: { code?: string; count?: number; paths?: ReadonlyArray<string> } }
        )?.data;
        // Assert
        expect(data?.code).toBe('MERGE_HAS_CONFLICTS');
        expect(data?.count).toBe(1);
        expect(data?.paths).toEqual(['file-b.txt']);
      });
    });
  });

  describe('Given a resolved conflict with no MERGE_MSG draft', () => {
    describe('When commit runs with empty message', () => {
      it('Then throws EMPTY_COMMIT_MESSAGE (the empty user message + no draft branch)', async () => {
        // Arrange — set up a conflict, resolve it, manually delete
        // MERGE_MSG to exercise the (c) branch of resolveCommitMessage
        // (empty user message + no MERGE_MSG → sanitizeMessage rejects).
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);
        await mergeRun(ctx, { rev: 'feature', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'RESOLVED\n');
        await add(ctx, ['file.txt']);
        await ctx.fs.rm(`${ctx.layout.gitDir}/MERGE_MSG`);

        // Act / Assert
        let caught: unknown;
        try {
          await commit(ctx, { message: '', author });
        } catch (err) {
          caught = err;
        }
        // Assert
        expect((caught as { data?: { code?: string } })?.data?.code).toBe('EMPTY_COMMIT_MESSAGE');
      });
    });
  });

  describe('Given a resolved conflict and an empty commit message', () => {
    describe('When commit runs', () => {
      it('Then the MERGE_MSG draft is used as the commit message', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await setupConflictingMerge(ctx);
        await mergeRun(ctx, { rev: 'feature', author, message: 'Merge feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'RESOLVED\n');
        await add(ctx, ['file.txt']);

        // Act — empty user message; commit should fall back to MERGE_MSG.
        const result = await commit(ctx, { message: '', author });

        // Assert
        const { readObject } = await import(
          '../../../../src/application/primitives/read-object.js'
        );
        const commitObj = await readObject(ctx, result.id);
        if (commitObj.type !== 'commit') throw new Error('not a commit');
        expect(commitObj.data.message).toBe('Merge feature\n');
      });
    });
  });
});

import { asBareContext, recordingProgress, withProgress } from './fixtures.js';

describe('merge — bounded blob reads', () => {
  describe('Given a conflicting merge', () => {
    describe('When the merger runs', () => {
      it('Then ours/theirs/base blob reads OVERLAP at the content-merger phase (parallelism)', async () => {
        // Arrange — set up a conflicting merge so the three blob reads
        // (ours/theirs/base) all happen inside `buildContentMerger`. Pre-
        // compute the three loose-object paths for the conflicting `file.txt`
        // blob on each side; scope the in-flight counter to ONLY those three
        // paths so the earlier `flattenTree` parallel walks (3 tree reads in
        // parallel) don't taint the assertion. A serial mutation of
        // `Promise.all` inside `buildContentMerger` would drop the conflict-
        // blob in-flight count to 1.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'base\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-main', author });

        // Compute the three blob ids (base/feature/main) then derive their
        // loose-object paths. Only reads to these specific paths bump the
        // counter — flattenTree's tree reads are excluded.
        const { computeLooseObjectPath } = await import(
          '../../../../src/domain/storage/loose-path.js'
        );
        const blobIds = new Set<string>();
        const collectBlob = async (branchName: string): Promise<void> => {
          const tip = await resolveRef(ctx, `refs/heads/${branchName}` as RefName);
          const commitObj = await readObject(ctx, tip);
          if (commitObj.type !== 'commit') throw new Error('not a commit');
          const tree = (await readObject(ctx, commitObj.data.tree)) as Tree;
          const entry = tree.entries.find((e) => e.name === 'file.txt');
          if (entry !== undefined) blobIds.add(entry.id);
        };
        await collectBlob('main');
        await collectBlob('feature');
        // Walk main's parent to grab the base blob id.
        const mainTip = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const mainCommit = await readObject(ctx, mainTip);
        if (mainCommit.type !== 'commit') throw new Error('not a commit');
        const baseCommitId = mainCommit.data.parents[0];
        if (baseCommitId !== undefined) {
          const baseCommit = await readObject(ctx, baseCommitId);
          if (baseCommit.type === 'commit') {
            const baseTree = (await readObject(ctx, baseCommit.data.tree)) as Tree;
            const baseEntry = baseTree.entries.find((e) => e.name === 'file.txt');
            if (baseEntry !== undefined) blobIds.add(baseEntry.id);
          }
        }
        const objectsDir = `${ctx.layout.gitDir}/objects/`;
        const conflictBlobPaths = new Set(
          [...blobIds].map((id) => `${objectsDir}${computeLooseObjectPath(id as ObjectId)}`),
        );

        let inFlight = 0;
        let maxInFlight = 0;
        const originalRead = ctx.fs.read.bind(ctx.fs);
        const originalExists = ctx.fs.exists.bind(ctx.fs);
        const trackConflictBlobOp = async <T>(path: string, op: () => Promise<T>): Promise<T> => {
          if (!conflictBlobPaths.has(path)) return op();
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await Promise.resolve();
            return await op();
          } finally {
            inFlight -= 1;
          }
        };
        (ctx.fs as { read: typeof originalRead }).read = (path: string) =>
          trackConflictBlobOp(path, () => originalRead(path));
        (ctx.fs as { exists: typeof originalExists }).exists = (path: string) =>
          trackConflictBlobOp(path, () => originalExists(path));

        // Act — conflicting merge invokes contentMerger which reads the
        // three blobs via Promise.all. Throws MERGE_HAS_CONFLICTS after.
        try {
          await mergeRun(ctx, { rev: 'feature', author });
        } catch {
          // expected MERGE_HAS_CONFLICTS — irrelevant to the assertion.
        }

        // Assert — at some moment ≥ 2 CONFLICT-BLOB reads were in flight
        // simultaneously. A sequential merger over the three blob ids would
        // never observe inFlight ≥ 2 for THIS scoped set.
        expect(maxInFlight).toBeGreaterThanOrEqual(2);
      });
    });
  });
});

describe('merge — progress reporting', () => {
  describe('Given an up-to-date merge', () => {
    describe('When run', () => {
      it('Then NO progress events fire (early return before start)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'm', author });
        const { reporter, events } = recordingProgress();

        // Act
        await mergeRun(withProgress(ctx, reporter), { rev: 'main' });

        // Assert
        expect(events).toEqual([]);
      });
    });
  });

  describe('Given a real merge', () => {
    describe('When run', () => {
      it('Then a merge:write-files end event fires (finally block runs)', async () => {
        // Arrange — diverged histories force a true merge through mergeCommit's
        // try/finally; the `finally { progress.end }` block must emit an `end`.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        await commit(ctx, { message: 'on-main', author });
        const { reporter, events } = recordingProgress();

        // Act
        await mergeRun(withProgress(ctx, reporter), { rev: 'feature', author });

        // Assert — both a start and the finally-block end fired for the op.
        expect(events).toContainEqual({ kind: 'start', op: 'merge:write-files' });
        expect(events).toContainEqual({ kind: 'end', op: 'merge:write-files' });
      });
    });
  });
});

describe('merge — guard rails', () => {
  describe('Given a bare repository', () => {
    describe('When merge runs', () => {
      it('Then throws WORK_TREE_REQUIRED with operation=merge', async () => {
        // Arrange
        const ctx0 = createMemoryContext();
        await init(ctx0);
        const ctx = asBareContext(ctx0);

        // Act
        let caught: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature' });
        } catch (err) {
          caught = err;
        }

        // Assert — `operation` carries the literal 'merge'.
        const data = (caught as { data?: { code?: string; operation?: string } })?.data;
        expect(data?.code).toBe('WORK_TREE_REQUIRED');
        expect(data?.operation).toBe('merge');
      });
    });
  });

  describe('Given a detached HEAD diverged from a branch', () => {
    /** HEAD detached at `main`, which diverged from `side`. */
    const seedDetached = async (): Promise<{
      ctx: Context;
      base: ObjectId;
      ours: ObjectId;
      theirs: ObjectId;
    }> => {
      const ctx = createMemoryContext();
      await init(ctx, { initialBranch: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
      await add(ctx, ['a.txt']);
      const base = await commit(ctx, { message: 'base', author });
      await branchCreate(ctx, { name: 'side' });
      await checkout(ctx, { rev: 'side' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s.txt`, 's');
      await add(ctx, ['s.txt']);
      const theirs = await commit(ctx, { message: 'side', author });
      await checkout(ctx, { rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm');
      await add(ctx, ['m.txt']);
      const ours = await commit(ctx, { message: 'main', author });
      await checkout(ctx, { rev: ours.id });
      return { ctx, base: base.id, ours: ours.id, theirs: theirs.id };
    };

    describe('When merge is given the branch', () => {
      it('Then HEAD stays detached at the two-parent merge commit', async () => {
        // Arrange
        const { ctx, ours, theirs } = await seedDetached();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author, committer: author });

        // Assert
        expect(result).toEqual({
          kind: 'merge',
          id: expect.any(String),
          branch: undefined,
          parents: [ours, theirs],
        });
        const head = await getRefStore(ctx).resolveDirect('HEAD' as RefName);
        expect(head).toEqual({ kind: 'direct', id: (result as { id: ObjectId }).id });
      });

      it("Then the commit is titled into HEAD and HEAD logs git's merge note", async () => {
        // Arrange
        const { ctx } = await seedDetached();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author, committer: author });

        // Assert
        const made = await readObject(ctx, (result as { id: ObjectId }).id);
        expect(made.type === 'commit' && made.data.message).toBe("Merge branch 'side' into HEAD\n");
        expect((await readReflog(ctx, 'HEAD' as RefName)).at(-1)?.message).toBe(
          "merge side: Merge made by the 'ort' strategy.",
        );
      });
    });

    describe('When merge fast-forwards to the branch', () => {
      it('Then HEAD moves detached and logs the fast-forward', async () => {
        // Arrange
        const { ctx, base, theirs } = await seedDetached();
        await checkout(ctx, { rev: base });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side' });

        // Assert
        expect(result).toEqual({ kind: 'fast-forward', id: theirs, branch: undefined });
        const head = await getRefStore(ctx).resolveDirect('HEAD' as RefName);
        expect(head).toEqual({ kind: 'direct', id: theirs });
        expect((await readReflog(ctx, 'HEAD' as RefName)).at(-1)?.message).toBe(
          'merge side: Fast-forward',
        );
      });
    });

    describe('When merge is told fast-forward only', () => {
      it('Then it refuses NON_FAST_FORWARD on HEAD', async () => {
        // Arrange
        const { ctx, ours, theirs } = await seedDetached();
        const sut = mergeRun;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, { rev: 'side', fastForward: 'only' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'NON_FAST_FORWARD',
          ref: 'HEAD',
          local: ours,
          remote: theirs,
        });
      });
    });

    describe('When merge.suppressDest names HEAD', () => {
      it('Then the title drops the destination', async () => {
        // Arrange
        const { ctx } = await seedDetached();
        const configPath = `${ctx.layout.gitDir}/config`;
        const config = await ctx.fs.readUtf8(configPath);
        await ctx.fs.writeUtf8(configPath, `${config}[merge]\n  suppressDest = HEAD\n`);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author, committer: author });

        // Assert
        const made = await readObject(ctx, (result as { id: ObjectId }).id);
        expect(made.type === 'commit' && made.data.message).toBe("Merge branch 'side'\n");
      });
    });
  });

  describe('Given a target that is a strict ancestor branch of HEAD', () => {
    describe('When merge runs', () => {
      it('Then result.kind=up-to-date (base===theirId short-circuit)', async () => {
        // Arrange — main advances two commits; `old` branch stays at the first.
        // The merge target `old` is a STRICT ancestor: base===theirId but
        // base!==ourId, so only the `base === theirId` guard catches it.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'old' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const second = await commit(ctx, { message: 'second', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'old', author });

        // Assert — up-to-date, NOT a fresh merge commit.
        expect(result.kind).toBe('up-to-date');
        if (result.kind !== 'up-to-date') throw new Error('expected up-to-date');
        expect(result.id).toBe(second.id);
      });
    });
  });

  describe('Given a clean merge with an empty message', () => {
    describe('When merge runs', () => {
      it('Then throws EMPTY_COMMIT_MESSAGE (allowEmpty=false)', async () => {
        // Arrange — diverged histories so a true clean merge is attempted.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        await commit(ctx, { message: 'on-main', author });

        // Act
        let caught: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature', author, message: '' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { code?: string } })?.data?.code).toBe('EMPTY_COMMIT_MESSAGE');
      });
    });
  });

  describe('Given a clean merge', () => {
    describe('When merge runs', () => {
      it('Then the merge commit object records both parents', async () => {
        // Arrange — diverged histories; assert the commit OBJECT's parents
        // (commitData.parents), not just the result envelope.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        const preMain = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const featureTip = await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        const mainTip = await commit(ctx, { message: 'on-main', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — exactly [ourId, theirId]; not an empty parents array.
        expect(result.kind).toBe('merge');
        if (result.kind !== 'merge') throw new Error('expected merge kind');
        const mergeCommit = await readObject(ctx, result.id);
        if (mergeCommit.type !== 'commit') throw new Error('not a commit');
        expect(mergeCommit.data.parents).toEqual([mainTip.id, featureTip.id]);
        expect(mergeCommit.data.parents).not.toEqual([]);
        expect(preMain).not.toBe(mainTip.id);
      });
    });
  });
});

describe('merge — updateRef CAS guard', () => {
  // Patch readUtf8 so the SECOND read of `refs/heads/main` (the updateRef
  // CAS read) returns a fabricated id, simulating a concurrent ref move.
  // resolveRef reads it once first; the CAS reads it again.
  /** The reads of `main` the local-changes snapshot adds before the merge commit's own. */
  const SNAPSHOT_HEAD_READS = 1;

  const patchStaleMainRef = (
    ctx: ReturnType<typeof createMemoryContext>,
    readsBeforeStale = 1,
  ): void => {
    const refPath = `${ctx.layout.gitDir}/refs/heads/main`;
    const staleId = '1'.repeat(40);
    let mainReads = 0;
    const original = ctx.fs.openWithNoFollow.bind(ctx.fs);
    (ctx.fs as { openWithNoFollow: typeof original }).openWithNoFollow = async (path, mode) => {
      if (path !== refPath) return original(path, mode);
      mainReads += 1;
      if (mainReads > readsBeforeStale) await ctx.fs.writeUtf8(refPath, `${staleId}\n`);
      return original(path, mode);
    };
  };

  describe('Given the branch ref moved before a fast-forward updateRef', () => {
    describe('When merge runs', () => {
      it('Then throws REF_UPDATE_CONFLICT (expected guard)', async () => {
        // Arrange — fast-forward setup.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });
        patchStaleMainRef(ctx);

        // Act
        let caught: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature' });
        } catch (err) {
          caught = err;
        }

        // Assert — the `{ expected: ourId }` CAS rejects the stale ref.
        expect((caught as { data?: { code?: string } })?.data?.code).toBe('REF_UPDATE_CONFLICT');
      });
    });
  });

  describe('Given the branch ref moved before a clean-merge updateRef', () => {
    describe('When merge runs', () => {
      it('Then throws REF_UPDATE_CONFLICT (expected guard)', async () => {
        // Arrange — diverged histories → clean merge → commitCleanMerge's updateRef.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        await commit(ctx, { message: 'on-main', author });
        patchStaleMainRef(ctx, SNAPSHOT_HEAD_READS + 1);

        // Act
        let caught: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature', author });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { code?: string } })?.data?.code).toBe('REF_UPDATE_CONFLICT');
      });
    });
  });

  describe('Given a working-tree write fails mid conflict-persist', () => {
    describe('When merge runs', () => {
      it('Then the index lock is released so a retry is not RESOURCE_LOCKED', async () => {
        // Arrange — a content conflict; patch fs.write to throw on the
        // working-tree conflict file the FIRST time so writeConflictingWorkingTree
        // fails inside persistConflictState's try. The finally block must
        // release the index lock.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'base\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-main', author });

        const conflictFile = `${ctx.layout.workDir}/file.txt`;
        const originalWrite = ctx.fs.write.bind(ctx.fs);
        let failOnce = true;
        (ctx.fs as { write: typeof originalWrite }).write = async (path, data) => {
          if (failOnce && path === conflictFile) {
            failOnce = false;
            throw new Error('injected working-tree write failure');
          }
          return originalWrite(path, data);
        };

        // Act — first merge fails mid-persist; lock must be released by finally.
        let firstError: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature', author });
        } catch (err) {
          firstError = err;
        }

        // Assert — first merge threw the injected error, AND the lock file is gone.
        expect((firstError as Error)?.message).toBe('injected working-tree write failure');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });
});

/** Record `id` as the gitlink staged at `path`, as `git add -f <submodule>` does past an ignore mode. */
const stageGitlinkAt = async (ctx: Context, path: string, id: ObjectId): Promise<void> => {
  const index = await readIndex(ctx);
  const entries = index.entries.map((entry) => (entry.path === path ? { ...entry, id } : entry));
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries, extensions: [] }, ctx),
  );
  invalidateIndexCache(ctx);
};

describe('merge — conflicting-write atomicity', () => {
  describe('Given a clean merge where one added path is hostile and a sibling path is clean', () => {
    describe('When merge runs', () => {
      it('Then throws INVALID_INDEX_ENTRY and the clean sibling is never written', async () => {
        // Arrange — theirs adds the hostile `sub/.` and edits `clean.txt`, both resolving
        // cleanly against an index that matches HEAD (git refuses a dirty index before any
        // merge). The clean arm validates the whole write set before writing, so the clean
        // sibling is never written; the conflict arm's hoisted gate is pinned by the
        // apply-merge-to-worktree row over a `sub/.` both sides changed.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/clean.txt`, 'base-clean\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/ours.txt`, 'base\n');
        await add(ctx, ['clean.txt', 'ours.txt']);
        const base = await commit(ctx, { message: 'base', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/ours.txt`, 'ours\n');
        await add(ctx, ['ours.txt']);
        await commit(ctx, { message: 'ours-edit', author });

        const cleanTheirs = await writeBlob(ctx, 'THEIRS-CLEAN\n');
        const baseOurs = await writeBlob(ctx, 'base\n');
        const dotTheirs = await writeBlob(ctx, 'theirs\n');
        const featureTree = await writeTreeMod.writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'clean.txt', cleanTheirs),
          treeEntry(FILE_MODE.REGULAR, 'ours.txt', baseOurs),
          treeEntry(
            FILE_MODE.DIRECTORY,
            'sub',
            await writeTreeMod.writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, '.', dotTheirs)]),
          ),
        ]);
        const { createCommit: createCommitPrim } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const featureCommitId = await createCommitPrim(ctx, {
          tree: featureTree,
          parents: [base.id],
          author,
          committer: author,
          message: 'theirs-adds-hostile',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/feature' as RefName, featureCommitId, {
          reflogMessage: 'branch: Created from seed',
        });

        // Act
        let caught: unknown;
        try {
          await mergeRun(ctx, { rev: 'feature', author });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; reason?: string } })?.data;
        expect(data?.code).toBe('INVALID_INDEX_ENTRY');
        expect(data?.reason).toBe("'.' segment rejected");
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/clean.txt`)).toBe('base-clean\n');
      });
    });
  });
});

describe('merge — conflicting-write atomicity under strategy resolve', () => {
  describe('Given theirs adds a hostile path and conflicts with ours on another', () => {
    describe('When merge runs', () => {
      it('Then throws INVALID_INDEX_ENTRY and neither the conflict nor the clean sibling is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'base\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/clean.txt`, 'base-clean\n');
        await add(ctx, ['file.txt', 'clean.txt']);
        const base = await commit(ctx, { message: 'base', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-main', author });
        const hostile = treeEntry(FILE_MODE.REGULAR, '.', await writeBlob(ctx, 'dot\n'));
        const featureTree = await writeTreeMod.writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'clean.txt', await writeBlob(ctx, 'THEIRS-CLEAN\n')),
          treeEntry(FILE_MODE.REGULAR, 'file.txt', await writeBlob(ctx, 'FEATURE\n')),
          treeEntry(FILE_MODE.DIRECTORY, 'sub', await writeTreeMod.writeTree(ctx, [hostile])),
        ]);
        const { createCommit: createCommitPrim } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const feature = await createCommitPrim(ctx, {
          tree: featureTree,
          parents: [base.id],
          author,
          committer: author,
          message: 'theirs',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/feature' as RefName, feature, {
          reflogMessage: 'branch: Created from seed',
        });
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: 'feature', strategy: 'resolve', author }).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.' segment rejected",
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`)).toBe('MAIN\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/clean.txt`)).toBe('base-clean\n');
      });
    });
  });
});

describe('merge — conflicting-write atomicity under Windows path syntax', () => {
  const seedBackslashTheirs = async (): Promise<ReturnType<typeof createMemoryContext>> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'base\n');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/clean.txt`, 'base-clean\n');
    await add(ctx, ['file.txt', 'clean.txt']);
    const base = await commit(ctx, { message: 'base', author });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
    await add(ctx, ['file.txt']);
    await commit(ctx, { message: 'on-main', author });
    const featureTree = await writeTreeMod.writeTree(ctx, [
      treeEntry(FILE_MODE.REGULAR, 'clean.txt', await writeBlob(ctx, 'THEIRS-CLEAN\n')),
      treeEntry(FILE_MODE.REGULAR, 'file.txt', await writeBlob(ctx, 'FEATURE\n')),
      treeEntry(FILE_MODE.REGULAR, 'x\\y', await writeBlob(ctx, 'backslash\n')),
    ]);
    const { createCommit: createCommitPrim } = await import(
      '../../../../src/application/primitives/create-commit.js'
    );
    const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
    const feature = await createCommitPrim(ctx, {
      tree: featureTree,
      parents: [base.id],
      author,
      committer: author,
      message: 'theirs',
      extraHeaders: [],
    });
    await updateRef(ctx, 'refs/heads/feature' as RefName, feature, {
      reflogMessage: 'branch: Created from seed',
    });
    return ctx;
  };

  describe('Given theirs adds x\\y and conflicts with ours on another', () => {
    describe('When merge runs under Windows path syntax', () => {
      it('Then throws INVALID_INDEX_ENTRY and neither the conflict nor the clean sibling is written', async () => {
        // Arrange
        const ctx = await seedBackslashTheirs();
        const sut = mergeRun;

        // Act
        const caught = await sut(
          { ...ctx, windowsPathSyntax: true },
          { rev: 'feature', strategy: 'resolve', author },
        ).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: 'backslash rejected under Windows path syntax',
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`)).toBe('MAIN\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/clean.txt`)).toBe('base-clean\n');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/x\\y`)).toBe(false);
      });
    });

    describe('When merge runs under POSIX path syntax', () => {
      it('Then it conflicts and writes x\\y', async () => {
        // Arrange
        const ctx = await seedBackslashTheirs();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', strategy: 'resolve', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/x\\y`)).toBe(true);
      });
    });

    describe('When the default strategy runs under Windows path syntax', () => {
      it('Then throws INVALID_INDEX_ENTRY and neither the conflict nor the clean sibling is written', async () => {
        // Arrange
        const ctx = await seedBackslashTheirs();
        const sut = mergeRun;

        // Act
        const caught = await sut(
          { ...ctx, windowsPathSyntax: true },
          { rev: 'feature', author },
        ).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: 'backslash rejected under Windows path syntax',
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/file.txt`)).toBe('MAIN\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/clean.txt`)).toBe('base-clean\n');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/x\\y`)).toBe(false);
      });
    });

    describe('When the default strategy runs under POSIX path syntax', () => {
      it('Then it conflicts and writes x\\y', async () => {
        // Arrange
        const ctx = await seedBackslashTheirs();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/x\\y`)).toBe(true);
      });
    });
  });
});

describe('merge commit — HEAD through a chain of symbolic refs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given HEAD -> refs/heads/s -> refs/heads/x and a diverged feature branch', () => {
    describe('When merge records a merge commit', () => {
      it('Then x, s and HEAD each log the merge from the pre-merge id', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'x' });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'x' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        const ours = await commit(ctx, { message: 'third', author });
        await chainHeadThroughS(ctx, 'refs/heads/x');
        freezeClock();

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', message: 'merge', author });

        // Assert
        const created = result.kind === 'merge' ? result.id : undefined;
        const line = `${ours.id} ${created} tsgit <tsgit@localhost> ${FROZEN_SECONDS} +0000\tmerge feature: Merge made by the 'ort' strategy.`;
        expect(await lastReflogLine(ctx, 'refs/heads/x')).toBe(line);
        expect(await lastReflogLine(ctx, 'refs/heads/s')).toBe(line);
        expect(await lastReflogLine(ctx, 'HEAD')).toBe(line);
      });
    });
  });
});

describe('merge — internal reflog action', () => {
  const seedFastForward = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    await commit(ctx, { message: 'first', author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
    await add(ctx, ['b.txt']);
    await commit(ctx, { message: 'second', author });
    await checkout(ctx, { rev: 'main' });
    return ctx;
  };

  describe('Given a merge, with or without an internal reflogAction override', () => {
    describe('When merge runs', () => {
      it.each([
        {
          label: 'the default "merge <rev>" prefix is recorded for a fast-forward',
          mergeOptions: { rev: 'feature' } as const,
          internalOptions: undefined,
          expected: 'merge feature: Fast-forward',
        },
        {
          label:
            'the default "merge <rev>" merge-commit prefix is recorded for a forced merge commit',
          mergeOptions: { rev: 'feature', fastForward: 'never', message: 'merge', author } as const,
          internalOptions: undefined,
          expected: "merge feature: Merge made by the 'ort' strategy.",
        },
        {
          label: '"pull: Fast-forward" is recorded when reflogAction is "pull"',
          mergeOptions: { rev: 'feature' } as const,
          internalOptions: { reflogAction: 'pull' } as const,
          expected: 'pull: Fast-forward',
        },
        {
          label:
            '"pull: Merge made by the \'ort\' strategy." is recorded for a forced merge with reflogAction "pull"',
          mergeOptions: { rev: 'feature', fastForward: 'never', message: 'merge', author } as const,
          internalOptions: { reflogAction: 'pull' } as const,
          expected: "pull: Merge made by the 'ort' strategy.",
        },
      ])('Then $label', async ({ mergeOptions, internalOptions, expected }) => {
        // Arrange
        const ctx = await seedFastForward();

        // Act
        await mergeRun(ctx, mergeOptions, internalOptions);

        // Assert
        const messages = (await readReflog(ctx, 'refs/heads/main' as RefName)).map(
          (e) => e.message,
        );
        expect(messages).toContain(expected);
      });
    });
  });
});

describe('resolveMergeAuthor / resolveMergeCommitter (direct)', () => {
  describe('Given no explicit author and a configured user', () => {
    describe('When resolveMergeAuthor runs', () => {
      it('Then returns the config user with a sane timestamp and +0000 offset', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[user]\n  name = Grace\n  email = grace@example.com\n',
        );
        const before = Math.floor(Date.now() / 1000);

        // Act
        const result = await resolveMergeAuthor(ctx, { rev: 'feature' });

        // Assert — name/email from config; timestamp is Date.now()/1000 (seconds,
        // not ms — kills the `/1000`→`*1000` mutant); offset is the literal +0000.
        const after = Math.floor(Date.now() / 1000);
        expect(result.name).toBe('Grace');
        expect(result.email).toBe('grace@example.com');
        expect(result.timezoneOffset).toBe('+0000');
        expect(result.timestamp).toBeGreaterThanOrEqual(before);
        expect(result.timestamp).toBeLessThanOrEqual(after);
      });
    });
  });

  describe('Given an explicit author', () => {
    describe('When resolveMergeAuthor runs', () => {
      it('Then the explicit author wins over config', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[user]\n  name = Grace\n  email = grace@example.com\n',
        );

        // Act
        const result = await resolveMergeAuthor(ctx, { rev: 'feature', author });

        // Assert
        expect(result).toEqual(author);
      });
    });
  });

  describe('Given an explicit committer', () => {
    describe('When resolveMergeCommitter runs', () => {
      it('Then the explicit committer wins over the author', async () => {
        // Arrange
        const committer: AuthorIdentity = {
          name: 'Linus',
          email: 'linus@example.com',
          timestamp: 1_700_000_500,
          timezoneOffset: '+0100',
        };

        // Act
        const result = resolveMergeCommitter({ rev: 'feature', committer }, author);

        // Assert
        expect(result).toEqual(committer);
      });
    });
  });

  describe('Given no explicit committer', () => {
    describe('When resolveMergeCommitter runs', () => {
      it('Then it falls back to the author', async () => {
        // Arrange & Act
        const result = resolveMergeCommitter({ rev: 'feature' }, author);

        // Assert
        expect(result).toEqual(author);
      });
    });
  });
});

describe('writeNestedTree (direct)', () => {
  describe('Given leaves at an escaped file name and under an escaped directory name', () => {
    describe('When writeNestedTree runs', () => {
      it('Then the tree names are the raw bytes, not U+FFFD', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'x');
        const leaves = [
          { path: '\uDCFF.txt' as FilePath, id: blobId, mode: FILE_MODE.REGULAR },
          { path: '\uDCFF/x' as FilePath, id: blobId, mode: FILE_MODE.REGULAR },
        ];

        // Act
        const result = await writeNestedTree(ctx, leaves);

        // Assert
        const tree = await readObject(ctx, result);
        if (tree.type !== 'tree') expect.unreachable();
        const names = tree.entries.map((e) => Array.from(e.nameBytes));
        expect(names).toContainEqual([0xff, 0x2e, 0x74, 0x78, 0x74]);
        expect(names).toContainEqual([0xff]);
        const dir = tree.entries.find((e) => e.nameBytes.length === 1);
        const sub = await readObject(ctx, dir?.id as ObjectId);
        if (sub.type !== 'tree') expect.unreachable();
        expect(sub.entries.map((e) => e.name)).toEqual(['x']);
      });
    });
  });

  describe('Given core.maxTreeDepth configured to zero and a top-level leaf', () => {
    describe('When writeNestedTree runs', () => {
      it('Then it completes — zero permits exactly the top level', async () => {
        // Arrange — the companion to the negative case, and the one that
        // separates `maxDepth < 0` from `maxDepth <= 0`: a cap of 0 must still
        // admit depth-0 entries, so a flat leaf list writes a tree.
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, '0');
        const blobId = await writeBlob(ctx, DEEP_CHAIN_LEAF_CONTENT);
        const leaves = [{ path: 'f.txt' as FilePath, id: blobId, mode: FILE_MODE.REGULAR }];

        // Act
        const result = await writeNestedTree(ctx, leaves);

        // Assert
        const tree = await readObject(ctx, result);
        expect(tree.type).toBe('tree');
      });
    });
  });

  describe('Given core.maxTreeDepth configured negative and a top-level leaf', () => {
    describe('When writeNestedTree runs', () => {
      it('Then it throws TREE_DEPTH_EXCEEDED at depth 0 — the root itself is refused', async () => {
        // Arrange — a negative cap is a valid cap, not "unlimited": the root
        // sits at depth 0 and `0 > -1`, so even a flat leaf list is refused
        // before anything is partitioned. Matches the traversal sites, where
        // real git also refuses a flat tree under a negative cap.
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, '-1');
        const blobId = await writeBlob(ctx, DEEP_CHAIN_LEAF_CONTENT);
        const leaves = [{ path: 'f.txt' as FilePath, id: blobId, mode: FILE_MODE.REGULAR }];

        // Act + Assert
        try {
          await writeNestedTree(ctx, leaves);
          expect.unreachable();
        } catch (error) {
          const data = (error as { data: { code: string; depth: number } }).data;
          expect(data.code).toBe('TREE_DEPTH_EXCEEDED');
          expect(data.depth).toBe(0);
        }
      });
    });
  });

  describe('Given config unset (default cap) and a leaf at exactly the default depth', () => {
    describe('When writeNestedTree runs', () => {
      it('Then it completes and the tree round-trips', async () => {
        // Arrange — this is the assertion that distinguishes an explicit
        // stack from recursion: before the rewrite, writeNestedTree's own
        // recursion overflows the JS call stack well before reaching
        // DEFAULT_MAX_TREE_DEPTH (2048).
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, DEEP_CHAIN_LEAF_CONTENT);
        const path = deepIndexPath(DEFAULT_MAX_TREE_DEPTH) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];
        const expectedRootId = await buildTreeChain(ctx, DEFAULT_MAX_TREE_DEPTH);

        // Act
        const result = await writeNestedTree(ctx, leaves);

        // Assert — identity against an independently-built chain of the
        // same shape proves the write order too, not just "no throw".
        expect(result).toBe(expectedRootId);
      });
    });
  });

  describe('Given config unset (default cap) and a leaf one past the default depth', () => {
    describe('When writeNestedTree runs', () => {
      it('Then it throws TREE_DEPTH_EXCEEDED with the exact depth', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'x');
        const path = deepIndexPath(DEFAULT_MAX_TREE_DEPTH + 1) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];

        // Act
        let caught: unknown;
        try {
          await writeNestedTree(ctx, leaves);
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; depth?: number } })?.data;
        expect(data?.code).toBe('TREE_DEPTH_EXCEEDED');
        expect(data?.depth).toBe(DEFAULT_MAX_TREE_DEPTH + 1);
      });
    });
  });

  describe('Given core.maxTreeDepth configured to a small cap', () => {
    const SMALL_CAP = 4;

    describe('When a leaf is exactly at the configured cap', () => {
      it('Then it succeeds (depth > cap, not >=)', async () => {
        // Arrange — no subdirs beyond the cap; depth === cap must NOT throw.
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, String(SMALL_CAP));
        const blobId = await writeBlob(ctx, DEEP_CHAIN_LEAF_CONTENT);
        const path = deepIndexPath(SMALL_CAP) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];
        const expectedRootId = await buildTreeChain(ctx, SMALL_CAP);

        // Act
        const result = await writeNestedTree(ctx, leaves);

        // Assert
        expect(result).toBe(expectedRootId);
      });
    });

    describe('When a leaf is one level past the configured cap', () => {
      it('Then it throws TREE_DEPTH_EXCEEDED with depth = cap + 1', async () => {
        // Arrange — one extra `/` forces one extra level, tripping the cap
        // at cap + 1; this kills a `depth - 1` mutant and a `false`
        // conditional mutant on the guard.
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, String(SMALL_CAP));
        const blobId = await writeBlob(ctx, 'x');
        const path = deepIndexPath(SMALL_CAP + 1) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];

        // Act
        let caught: unknown;
        try {
          await writeNestedTree(ctx, leaves);
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; depth?: number } })?.data;
        expect(data?.code).toBe('TREE_DEPTH_EXCEEDED');
        expect(data?.depth).toBe(SMALL_CAP + 1);
      });
    });

    describe('When a leaf sits far beyond the configured cap (20x)', () => {
      it('Then it throws TREE_DEPTH_EXCEEDED with depth = cap + 1, never larger, never a RangeError', async () => {
        // Arrange — the DURING-descent guard fires as soon as depth crosses
        // the cap, without ever partitioning the levels beyond it: proves
        // the guard is reachable (not dead code behind a stack overflow)
        // regardless of how much deeper the input actually goes.
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, String(SMALL_CAP));
        const blobId = await writeBlob(ctx, 'x');
        const path = deepIndexPath(SMALL_CAP * 20) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];

        // Act
        let caught: unknown;
        try {
          await writeNestedTree(ctx, leaves);
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; depth?: number } })?.data;
        expect(data?.code).toBe('TREE_DEPTH_EXCEEDED');
        expect(data?.depth).toBe(SMALL_CAP + 1);
      });
    });
  });

  describe('Given the same fixture evaluated against two different configured caps', () => {
    const FIXTURE_DEPTH = 5;

    describe('When core.maxTreeDepth equals the fixture depth', () => {
      it('Then it completes (the cap is read from config, not hardcoded)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, String(FIXTURE_DEPTH));
        const blobId = await writeBlob(ctx, DEEP_CHAIN_LEAF_CONTENT);
        const path = deepIndexPath(FIXTURE_DEPTH) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];
        const expectedRootId = await buildTreeChain(ctx, FIXTURE_DEPTH);

        // Act
        const result = await writeNestedTree(ctx, leaves);

        // Assert
        expect(result).toBe(expectedRootId);
      });
    });

    describe('When core.maxTreeDepth is one less than the fixture depth', () => {
      it('Then the same fixture now refuses with depth = fixture depth', async () => {
        // Arrange — SAME fixture depth as the passing case above; only the
        // configured cap changes. A guard reading a hardcoded constant
        // instead of config would pass both cases identically.
        const ctx = await buildSeededContext();
        await seedMaxTreeDepth(ctx, String(FIXTURE_DEPTH - 1));
        const blobId = await writeBlob(ctx, 'x');
        const path = deepIndexPath(FIXTURE_DEPTH) as FilePath;
        const leaves = [{ path, id: blobId, mode: FILE_MODE.REGULAR }];

        // Act
        let caught: unknown;
        try {
          await writeNestedTree(ctx, leaves);
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; depth?: number } })?.data;
        expect(data?.code).toBe('TREE_DEPTH_EXCEEDED');
        expect(data?.depth).toBe(FIXTURE_DEPTH);
      });
    });
  });

  describe('Given more top-level leaf directories than the ioBound limit', () => {
    describe('When writeNestedTree runs', () => {
      it('Then subtree writes at the same trie level peak at exactly the bound', async () => {
        // Arrange — an explicit ioBound distinct from cpuBound so a
        // bucket-swap regression fails loudly. Each leaf sits in its own
        // top-level directory, so every one becomes a sibling frame at the
        // trie's deepest level, all writeTree calls fanning out together.
        const ioBound = 3;
        const base = await buildSeededContext();
        const ctx: typeof base = { ...base, concurrency: { cpuBound: 1, ioBound } };
        const width = ioBound + 4;
        const leaves = await Promise.all(
          Array.from({ length: width }, async (_unused, i) => ({
            path: `d${String(i).padStart(3, '0')}/f.txt` as FilePath,
            id: await writeBlob(ctx, `content-${i}`),
            mode: FILE_MODE.REGULAR,
          })),
        );
        let inFlight = 0;
        let maxInFlight = 0;
        const realWriteTree = writeTreeMod.writeTree;
        const spy = vi
          .spyOn(writeTreeMod, 'writeTree')
          .mockImplementation(async (spyCtx, entries) => {
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            await Promise.resolve();
            inFlight -= 1;
            return realWriteTree(spyCtx, entries);
          });

        // Act
        try {
          const result = await writeNestedTree(ctx, leaves);

          // Assert
          const tree = await readObject(ctx, result);
          expect(tree.type).toBe('tree');
          expect(maxInFlight).toBe(ioBound);
        } finally {
          spy.mockRestore();
        }
      });
    });
  });
});

describe('writeOutcomeToTree (direct)', () => {
  const seedBlob = async (
    ctx: ReturnType<typeof createMemoryContext>,
    text: string,
  ): Promise<ObjectId> =>
    writeObject(ctx, {
      type: 'blob',
      content: new TextEncoder().encode(text),
      id: '' as ObjectId,
    });

  describe('Given an outcome carrying resolvable bytes (unchanged / resolved-known / resolved-merged)', () => {
    describe('When writeOutcomeToTree runs', () => {
      it.each([
        {
          status: 'unchanged',
          path: 'u.txt' as FilePath,
          content: 'UNCHANGED-BYTES',
          label: 'the blob content is written to the working tree',
        },
        {
          status: 'resolved-known',
          path: 'k.txt' as FilePath,
          content: 'KNOWN-BYTES',
          label: 'the blob content is written to the working tree',
        },
        {
          status: 'resolved-merged',
          path: 'm.txt' as FilePath,
          content: 'MERGED-BYTES',
          label: 'the outcome bytes are written verbatim',
        },
      ] as const)('Then $label', async ({ status, path, content }) => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const outcome: Exclude<MergeOutcome, { readonly status: 'resolved-deleted' }> =
          status === 'resolved-merged'
            ? { status, path, bytes: new TextEncoder().encode(content), mode: FILE_MODE.REGULAR }
            : { status, path, id: await seedBlob(ctx, content), mode: FILE_MODE.REGULAR };

        // Act
        await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/${path}`)).toBe(content);
      });
    });
  });

  // Once flatten-raw stops refusing `.`/`..` at parse, a merged tree carrying
  // such a name reaches this writer for the first time — it must refuse
  // before anything touches the working tree.
  describe('Given an outcome named "."', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then throws INVALID_INDEX_ENTRY before any write is attempted', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const streamBlobSpy = vi.spyOn(streamBlobMod, 'streamBlob');
        const outcome: MergeOutcome = {
          status: 'unchanged',
          path: '.' as FilePath,
          id: await seedBlob(ctx, 'DOT-BYTES'),
          mode: FILE_MODE.REGULAR,
        };

        // Act
        let caught: unknown;
        let streamBlobCallCount: number;
        try {
          await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));
        } catch (err) {
          caught = err;
        } finally {
          streamBlobCallCount = streamBlobSpy.mock.calls.length;
          streamBlobSpy.mockRestore();
        }

        // Assert
        const data = (caught as { data?: { code?: string; reason?: string; offset?: number } })
          ?.data;
        expect(data?.code).toBe('INVALID_INDEX_ENTRY');
        expect(data?.reason).toBe("'.' segment rejected");
        expect(data?.offset).toBe(NO_PARSER_OFFSET);
        expect(streamBlobCallCount).toBe(0);
      });
    });
  });

  describe('Given an outcome named ".."', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then throws INVALID_INDEX_ENTRY before any write is attempted', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const streamBlobSpy = vi.spyOn(streamBlobMod, 'streamBlob');
        const outcome: MergeOutcome = {
          status: 'unchanged',
          path: '..' as FilePath,
          id: await seedBlob(ctx, 'DOTDOT-BYTES'),
          mode: FILE_MODE.REGULAR,
        };

        // Act
        let caught: unknown;
        let streamBlobCallCount: number;
        try {
          await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));
        } catch (err) {
          caught = err;
        } finally {
          streamBlobCallCount = streamBlobSpy.mock.calls.length;
          streamBlobSpy.mockRestore();
        }

        // Assert
        const data = (caught as { data?: { code?: string; reason?: string; offset?: number } })
          ?.data;
        expect(data?.code).toBe('INVALID_INDEX_ENTRY');
        expect(data?.reason).toBe("'..' segment rejected");
        expect(data?.offset).toBe(NO_PARSER_OFFSET);
        expect(streamBlobCallCount).toBe(0);
      });
    });
  });

  // A `resolved-deleted` outcome's path is sourced from the merge's `ours`
  // tree flatten, never from a parsed index — so the premise "this path
  // already passed validation when the index was parsed" does not hold for
  // it, and its removal must validate it like every other outcome.
  describe('Given a resolved-deleted outcome named ".."', () => {
    describe('When removeChangedOutcome runs', () => {
      it('Then throws INVALID_INDEX_ENTRY and the working-tree file is not removed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const outcome = { status: 'resolved-deleted', path: '..' as FilePath } as const;
        const removeSpy = vi.spyOn(writeFileMod, 'removeWorkingTreeFile');

        // Act
        let caught: unknown;
        let removeCallCount: number;
        try {
          await removeChangedOutcome(
            ctx,
            outcome,
            createLeadingPathScanner(ctx),
            survivingDirectoriesOf([]),
          );
        } catch (err) {
          caught = err;
        } finally {
          removeCallCount = removeSpy.mock.calls.length;
          removeSpy.mockRestore();
        }

        // Assert
        const data = (caught as { data?: { code?: string; reason?: string; offset?: number } })
          ?.data;
        expect(data?.code).toBe('INVALID_INDEX_ENTRY');
        expect(data?.reason).toBe("'..' segment rejected");
        expect(data?.offset).toBe(NO_PARSER_OFFSET);
        expect(removeCallCount).toBe(0);
      });
    });
  });
});

describe('writeOutcomeToTree (direct) — streaming', () => {
  const seedBlob = async (
    ctx: ReturnType<typeof createMemoryContext>,
    content: Uint8Array,
  ): Promise<ObjectId> => writeObject(ctx, { type: 'blob', content, id: '' as ObjectId });

  describe('Given an unchanged outcome', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then routes through writeWorkingTreeEntryStream (not buffered readBlob)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const bytes = new TextEncoder().encode('unchanged-stream');
        const id = await seedBlob(ctx, bytes);
        const outcome: MergeOutcome = {
          status: 'unchanged',
          path: 'u.txt' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };
        const writeStreamSpy = vi.spyOn(writeFileMod, 'writeWorkingTreeEntryStream');

        // Act
        await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(writeStreamSpy).toHaveBeenCalledOnce();
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/u.txt`)).toBe('unchanged-stream');

        writeStreamSpy.mockRestore();
      });
    });
  });

  describe('Given a resolved-known outcome', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then routes through writeWorkingTreeEntryStream and written bytes match blob content', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const bytes = new TextEncoder().encode('known-stream');
        const id = await seedBlob(ctx, bytes);
        const outcome: MergeOutcome = {
          status: 'resolved-known',
          path: 'k.txt' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };
        const writeStreamSpy = vi.spyOn(writeFileMod, 'writeWorkingTreeEntryStream');

        // Act
        await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(writeStreamSpy).toHaveBeenCalledOnce();
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/k.txt`)).toBe('known-stream');

        writeStreamSpy.mockRestore();
      });
    });
  });

  describe('Given a resolved-known outcome with a large blob (uncapped write)', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then the full content is written with no size cap', async () => {
        // Arrange — a blob large enough to fail a small explicit cap but fine uncapped
        const ctx = createMemoryContext();
        await init(ctx);
        const bytes = new Uint8Array(1024).fill(0x42); // 1 KiB, any hypothetical small cap would throw
        const id = await seedBlob(ctx, bytes);
        const outcome: MergeOutcome = {
          status: 'resolved-known',
          path: 'large.bin' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };

        // Act — must not throw; uncapped streaming path
        await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));

        // Assert — streamBlob called with exactly (ctx, id) — no third options arg
        const written = await ctx.fs.read(`${ctx.layout.workDir}/large.bin`);
        expect(written).toEqual(bytes);
      });
    });
  });

  describe('Given a resolved-merged outcome', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then routes through buffered writeWorkingTreeFile (not streamBlob) and streamBlob is never called', async () => {
        // Arrange — resolved-merged carries synthesised bytes in memory; no blob id to stream
        const ctx = createMemoryContext();
        await init(ctx);
        const outcome: MergeOutcome = {
          status: 'resolved-merged',
          path: 'm.txt' as FilePath,
          bytes: new TextEncoder().encode('MERGED-BYTES'),
          mode: FILE_MODE.REGULAR,
        };
        const streamBlobSpy = vi.spyOn(streamBlobMod, 'streamBlob');
        const writeStreamSpy = vi.spyOn(writeFileMod, 'writeWorkingTreeEntryStream');

        // Act
        await writeOutcomeToTree(outcome, undefined, await createMergeResultWriter(ctx, [], []));

        // Assert — streaming path must NOT be taken; mutation streaming it must die here
        expect(streamBlobSpy).not.toHaveBeenCalled();
        expect(writeStreamSpy).not.toHaveBeenCalled();
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/m.txt`)).toBe('MERGED-BYTES');

        streamBlobSpy.mockRestore();
        writeStreamSpy.mockRestore();
      });
    });
  });

  describe('Given an unchanged outcome on an excluded sparse path', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then short-circuits before opening any stream (isExcluded guard precedes stream open)', async () => {
        // Arrange — matcher that excludes everything
        const ctx = createMemoryContext();
        await init(ctx);
        const bytes = new TextEncoder().encode('excluded-data');
        const id = await seedBlob(ctx, bytes);
        const outcome: MergeOutcome = {
          status: 'unchanged',
          path: 'ex.txt' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };
        // SparseMatcher is (path: FilePath) => boolean; returning false means excluded
        const excludesMatcher = (() => false) as Parameters<typeof writeOutcomeToTree>[1];
        const streamBlobSpy = vi.spyOn(streamBlobMod, 'streamBlob');

        // Act
        await writeOutcomeToTree(
          outcome,
          excludesMatcher,
          await createMergeResultWriter(ctx, [], []),
        );

        // Assert — stream not opened; guard fires before stream
        expect(streamBlobSpy).not.toHaveBeenCalled();
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/ex.txt`)).toBe(false);

        streamBlobSpy.mockRestore();
      });
    });
  });
});

describe('buildConflictIndexEntries (direct)', () => {
  const fakeId = (c: string): ObjectId => c.repeat(40) as ObjectId;

  describe('Given an unchanged outcome', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then a stage-0 entry is produced for it', () => {
        // Arrange
        const outcomes: MergeOutcome[] = [
          {
            status: 'unchanged',
            path: 'u.txt' as FilePath,
            id: fakeId('a'),
            mode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], undefined, []);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.path).toBe('u.txt');
        expect(result[0]?.flags.stage).toBe(0);
      });
    });
  });

  describe('Given a resolved-known outcome', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then a stage-0 entry is produced for it', () => {
        // Arrange
        const outcomes: MergeOutcome[] = [
          {
            status: 'resolved-known',
            path: 'k.txt' as FilePath,
            id: fakeId('b'),
            mode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], undefined, []);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.path).toBe('k.txt');
        expect(result[0]?.flags.stage).toBe(0);
      });
    });
  });

  describe('Given a resolved-deleted outcome', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then no stage-0 entry is produced', () => {
        // Arrange — resolved-deleted contributes no stage-0 entry.
        const outcomes: MergeOutcome[] = [
          { status: 'resolved-deleted', path: 'd.txt' as FilePath },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], undefined, []);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a stage-0 outcome', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then the entry flags are assumeValid=false and skipWorktree=false', () => {
        // Arrange
        const outcomes: MergeOutcome[] = [
          {
            status: 'unchanged',
            path: 'f.txt' as FilePath,
            id: fakeId('c'),
            mode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], undefined, []);

        // Assert — every flag is literally false.
        expect(result[0]?.flags.assumeValid).toBe(false);
        expect(result[0]?.flags.skipWorktree).toBe(false);
        expect(result[0]?.flags.intentToAdd).toBe(false);
      });
    });
  });

  describe('Given stage-0 outcomes and a conflict whose paths interleave alphabetically', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then entries are sorted by (path, stage)', () => {
        // Arrange — stage-0 paths `zzz`/`aaa` and a content conflict on `mmm`.
        // `[...stage0, ...stageConflicts]` is `[zzz@0, aaa@0, mmm@1, mmm@2, mmm@3]`
        // — NOT sorted; the explicit `combined.sort` must reorder it.
        const outcomes: MergeOutcome[] = [
          {
            status: 'unchanged',
            path: 'zzz.txt' as FilePath,
            id: fakeId('e'),
            mode: FILE_MODE.REGULAR,
          },
          {
            status: 'resolved-known',
            path: 'aaa.txt' as FilePath,
            id: fakeId('d'),
            mode: FILE_MODE.REGULAR,
          },
        ];
        const conflicts: MergeConflict[] = [
          {
            type: 'content',
            path: 'mmm.txt' as FilePath,
            baseId: fakeId('1'),
            ourId: fakeId('2'),
            theirId: fakeId('3'),
            baseMode: FILE_MODE.REGULAR,
            ourMode: FILE_MODE.REGULAR,
            theirMode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, conflicts, undefined, []);

        // Assert — fully sorted by path, then by stage within `mmm.txt`.
        const order = result.map((e) => `${e.path}@${e.flags.stage}`);
        expect(order).toEqual(['aaa.txt@0', 'mmm.txt@1', 'mmm.txt@2', 'mmm.txt@3', 'zzz.txt@0']);
      });
    });
  });
});

describe('merge — sparse checkout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Matcher excluding any path that starts with `drop`.
  const excludesDrop = (p: FilePath): boolean => !p.startsWith('drop');

  const enableSparseSrcOnly = async (ctx: ReturnType<typeof createMemoryContext>) => {
    const { updateCoreConfig } = await import(
      '../../../../src/application/primitives/update-config.js'
    );
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n/src/\n');
    await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'true' });
  };

  /** A skip-worktree file present on disk keeps its bit. */
  const keepHiddenFiles = async (ctx: Context): Promise<void> => {
    const config = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);
    await ctx.fs.writeUtf8(
      `${ctx.layout.gitDir}/config`,
      `${config}[sparse]\n\texpectFilesOutsideOfPatterns = true\n`,
    );
    invalidateConfigCache(ctx);
  };

  const seedBlob = async (
    ctx: ReturnType<typeof createMemoryContext>,
    text: string,
  ): Promise<ObjectId> =>
    writeObject(ctx, { type: 'blob', content: new TextEncoder().encode(text), id: '' as ObjectId });

  describe('Given an unchanged outcome whose path the sparse matcher excludes', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then the file is not written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await seedBlob(ctx, 'X');
        const outcome: MergeOutcome = {
          status: 'unchanged',
          path: 'drop.txt' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };

        // Act
        await writeOutcomeToTree(outcome, excludesDrop, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/drop.txt`)).toBe(false);
      });
    });
  });

  describe('Given an unchanged outcome whose path the sparse matcher includes', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then the file is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await seedBlob(ctx, 'KEPT');
        const outcome: MergeOutcome = {
          status: 'unchanged',
          path: 'keep.txt' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };

        // Act
        await writeOutcomeToTree(outcome, excludesDrop, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/keep.txt`)).toBe('KEPT');
      });
    });
  });

  describe('Given a resolved-known outcome whose path the sparse matcher excludes', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then the file is not written', async () => {
        // Arrange — `resolved-known` is blob-backed like `unchanged`, so an
        // excluded path is skipped: its content is recoverable from the store.
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await seedBlob(ctx, 'X');
        const outcome: MergeOutcome = {
          status: 'resolved-known',
          path: 'drop.txt' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        };

        // Act
        await writeOutcomeToTree(outcome, excludesDrop, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/drop.txt`)).toBe(false);
      });
    });
  });

  describe('Given a resolved-merged outcome whose path the sparse matcher excludes', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then the file is not written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const outcome: MergeOutcome = {
          status: 'resolved-merged',
          path: 'drop.txt' as FilePath,
          bytes: new TextEncoder().encode('MERGED'),
          mode: FILE_MODE.REGULAR,
        };

        // Act
        await writeOutcomeToTree(outcome, excludesDrop, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/drop.txt`)).toBe(false);
      });
    });
  });

  describe('Given a resolved-merged outcome whose path the sparse matcher includes', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then the merged bytes are written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const outcome: MergeOutcome = {
          status: 'resolved-merged',
          path: 'keep.txt' as FilePath,
          bytes: new TextEncoder().encode('MERGED'),
          mode: FILE_MODE.REGULAR,
        };

        // Act
        await writeOutcomeToTree(outcome, excludesDrop, await createMergeResultWriter(ctx, [], []));

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/keep.txt`)).toBe('MERGED');
      });
    });
  });

  describe.each([
    ['drop.txt', true],
    ['keep.txt', false],
  ] as const)('Given a line-merged entry at %s', (path, skipWorktree) => {
    describe('When buildConflictIndexEntries runs', () => {
      it(`Then its stage-0 entry has skipWorktree ${skipWorktree}`, () => {
        // Arrange
        const id = 'd'.repeat(40) as ObjectId;
        const unmarked = buildConflictIndexEntries(
          [{ status: 'unchanged', path: path as FilePath, id, mode: FILE_MODE.REGULAR }],
          [],
          undefined,
          [],
        );

        // Act
        const result = buildConflictIndexEntries([], [], excludesDrop, unmarked);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.id).toBe(id);
        expect(result[0]?.flags.skipWorktree).toBe(skipWorktree);
      });
    });
  });

  describe('Given an unchanged outcome whose path the sparse matcher excludes', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then its stage-0 entry is skip-worktree', () => {
        // Arrange
        const outcomes: MergeOutcome[] = [
          {
            status: 'unchanged',
            path: 'drop.txt' as FilePath,
            id: 'a'.repeat(40) as ObjectId,
            mode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], excludesDrop, []);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.path).toBe('drop.txt');
        expect(result[0]?.flags.stage).toBe(0);
        expect(result[0]?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a resolved-known outcome whose path the sparse matcher excludes', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then its stage-0 entry is skip-worktree', () => {
        // Arrange
        const outcomes: MergeOutcome[] = [
          {
            status: 'resolved-known',
            path: 'drop.txt' as FilePath,
            id: 'b'.repeat(40) as ObjectId,
            mode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], excludesDrop, []);

        // Assert
        expect(result[0]?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given an unchanged outcome whose path the sparse matcher includes', () => {
    describe('When buildConflictIndexEntries runs', () => {
      it('Then its stage-0 entry is not skip-worktree', () => {
        // Arrange
        const outcomes: MergeOutcome[] = [
          {
            status: 'unchanged',
            path: 'keep.txt' as FilePath,
            id: 'c'.repeat(40) as ObjectId,
            mode: FILE_MODE.REGULAR,
          },
        ];

        // Act
        const result = buildConflictIndexEntries(outcomes, [], excludesDrop, []);

        // Assert
        expect(result[0]?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a sparse repo whose out-of-pattern file is present on disk', () => {
    const seedConflict = async (warn: (message: string) => void) => {
      const base = createMemoryContext();
      await init(base);
      const ctx = { ...base, logger: { warn } };
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'base-a\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'shared-b\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/c.txt`, 'base-c\n');
      await add(ctx, ['src/a.txt', 'docs/b.txt', 'docs/c.txt']);
      await commit(ctx, { message: 'base', author });
      await branchCreate(ctx, { name: 'feature' });
      await checkout(ctx, { rev: 'feature' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'FEATURE-a\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/c.txt`, 'FEATURE-c\n');
      await add(ctx, ['src/a.txt', 'docs/c.txt']);
      await commit(ctx, { message: 'on-feature', author });
      await checkout(ctx, { rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'MAIN-a\n');
      await add(ctx, ['src/a.txt']);
      await commit(ctx, { message: 'on-main', author });
      await enableSparseSrcOnly(ctx);
      return ctx;
    };

    const skipBitOf = async (ctx: Context, path: string): Promise<boolean | undefined> =>
      (await readIndex(ctx)).entries.find((e) => e.path === path)?.flags.skipWorktree;

    describe('When a conflicting merge runs and the file is clean', () => {
      it('Then the file is removed and its entry is skip-worktree', async () => {
        // Arrange
        const warn = vi.fn();
        const ctx = await seedConflict(warn);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        expect(await skipBitOf(ctx, 'docs/b.txt')).toBe(true);
        expect(warn).not.toHaveBeenCalled();
      });
    });

    describe('When a conflicting merge runs and the file holds local changes', () => {
      it('Then the file is kept, its entry is not skip-worktree, and one warning names it', async () => {
        // Arrange
        const warn = vi.fn();
        const ctx = await seedConflict(warn);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'dirty\n');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs/b.txt`)).toBe('dirty\n');
        expect(await skipBitOf(ctx, 'docs/b.txt')).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          'The following paths are not up to date and were left despite sparse patterns:\n\tdocs/b.txt\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.',
        );
      });
    });

    describe('When a conflicting merge runs, the file holds local changes and the merge changes another excluded file cleanly', () => {
      it('Then only the dirty file lacks the skip-worktree bit', async () => {
        // Arrange
        const ctx = await seedConflict(vi.fn());
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'dirty\n');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await skipBitOf(ctx, 'docs/b.txt')).toBe(false);
        expect(await skipBitOf(ctx, 'docs/c.txt')).toBe(true);
      });
    });
  });

  describe('Given src/a.txt conflicting and feature editing docs/b.txt, which the patterns leave out', () => {
    const commitBoth = async (ctx: Context, message: string, docs: string): Promise<void> => {
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, `${message}-a\n`);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, `${docs}\n`);
      await add(ctx, ['src/a.txt', 'docs/b.txt']);
      await commit(ctx, { message, author });
    };

    /** `main` is checked out in full, then sparse checkout starts to leave docs/ out. */
    const seedLeftOut = async (mainDocs: string): Promise<Context> => {
      const ctx = createMemoryContext();
      await init(ctx);
      await commitBoth(ctx, 'base', 'base-b');
      await branchCreate(ctx, { name: 'feature' });
      await checkout(ctx, { rev: 'feature' });
      await commitBoth(ctx, 'feature', 'feature-b');
      await checkout(ctx, { rev: 'main' });
      await commitBoth(ctx, 'main', mainDocs);
      await enableSparseSrcOnly(ctx);
      return ctx;
    };

    /** The same, docs/b.txt skip-worktree and off the disk, whatever is then put there. */
    const seedHidden = async (mainDocs: string): Promise<Context> => {
      const ctx = await seedLeftOut(mainDocs);
      await checkout(ctx, { rev: 'feature' });
      await checkout(ctx, { rev: 'main' });
      await keepHiddenFiles(ctx);
      return ctx;
    };

    const stagesOf = async (ctx: Context, path: string): Promise<ReadonlyArray<number>> =>
      (await readIndex(ctx)).entries
        .filter((entry) => entry.path === path)
        .map((entry) => entry.flags.stage);

    describe('When merge conflicts at the hidden path where a directory holding a file stands', () => {
      it('Then the directory gives way to the marked file', async () => {
        // Arrange
        const ctx = await seedHidden('main-b');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt/mine`, 'mine\n');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs/b.txt`)).toBe(
          '<<<<<<< HEAD\nmain-b\n=======\nfeature-b\n>>>>>>> feature\n',
        );
      });
    });

    describe('When merge runs over an edit of the hidden file', () => {
      it('Then it conflicts and the edit stays', async () => {
        // Arrange
        const ctx = await seedHidden('base-b');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'edited\n');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs/b.txt`)).toBe('edited\n');
        expect(await stagesOf(ctx, 'docs/b.txt')).toEqual([0]);
      });
    });

    describe('When merge conflicts at the path before it is hidden', () => {
      it.each([
        { title: 'the clean file is removed', deleted: false },
        { title: 'a deleted file stays absent', deleted: true },
      ])('Then the conflict is staged and $title', async ({ deleted }) => {
        // Arrange
        const ctx = await seedLeftOut('main-b');
        if (deleted) await ctx.fs.rm(`${ctx.layout.workDir}/docs/b.txt`);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesOf(ctx, 'docs/b.txt')).toEqual([1, 2, 3]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
      });
    });
  });

  describe('Given a skip-worktree file outside the patterns that feature deletes', () => {
    const seedHidden = async (history: 'behind' | 'diverged') => {
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'base-a\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'base-b\n');
      await add(ctx, ['src/a.txt', 'docs/b.txt']);
      await commit(ctx, { message: 'base', author });
      await branchCreate(ctx, { name: 'feature' });
      await checkout(ctx, { rev: 'feature' });
      await rm(ctx, ['docs/b.txt']);
      await commit(ctx, { message: 'on-feature', author });
      await enableSparseSrcOnly(ctx);
      await checkout(ctx, { rev: 'main' });
      if (history === 'diverged') {
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'MAIN-a\n');
        await add(ctx, ['src/a.txt']);
        await commit(ctx, { message: 'on-main', author });
      }
      await keepHiddenFiles(ctx);
      return ctx;
    };

    describe.each([
      ['fast-forwards', 'behind', {}],
      ['squashes a fast-forward', 'behind', { squash: true }],
      ['commits', 'diverged', {}],
      ['squashes', 'diverged', { squash: true }],
      ['stops before the commit', 'diverged', { commit: false }],
    ] as const)('When merge runs over an edit of the file and %s', (_, history, options) => {
      it('Then the file is deleted', async () => {
        // Arrange
        const ctx = await seedHidden(history);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'edited\n');
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: 'feature', author, ...options });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['src/a.txt']);
      });
    });

    describe('When merge runs with the resolve strategy and the file is clean', () => {
      it('Then the file stays and leaves the index', async () => {
        // Arrange
        const ctx = await seedHidden('diverged');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'base-b\n');
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: 'feature', author, strategy: 'resolve' });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs/b.txt`)).toBe('base-b\n');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['src/a.txt']);
      });
    });
  });

  describe('Given a repo without sparse checkout and a conflicting merge', () => {
    describe('When the merge stops on the conflict', () => {
      it('Then the index is not read on behalf of the sparse retirement', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'base\n');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'FEATURE\n');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'MAIN\n');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'on-main', author });
        const retire = vi.spyOn(sparseMoversMod, 'retireSparseMovers');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(retire).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a sparse repo', () => {
    describe('When a conflicting merge runs', () => {
      it('Then an excluded clean path is not re-materialised but the in-pattern conflict is', async () => {
        // Arrange — base has `src/a.txt` + `docs/b.txt`; main and feature each
        // change only `src/a.txt` (→ conflict). `docs/b.txt` is unchanged on every
        // side (→ a clean `unchanged` outcome). Sparse excludes `docs/`; the file
        // is removed from disk to mimic a sparse working tree.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'base-a\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'shared-b\n');
        await add(ctx, ['src/a.txt', 'docs/b.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'FEATURE-a\n');
        await add(ctx, ['src/a.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'MAIN-a\n');
        await add(ctx, ['src/a.txt']);
        await commit(ctx, { message: 'on-main', author });
        await enableSparseSrcOnly(ctx);
        await ctx.fs.rm(`${ctx.layout.workDir}/docs/b.txt`);

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert — the in-pattern conflict file is materialised with markers; the
        // excluded clean file stays absent (not re-materialised) and is recorded
        // skip-worktree.
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/src/a.txt`)).toContain('<<<<<<<');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const index = await readIndex(ctx);
        expect(index.entries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree).toBe(true);
        const srcStages = index.entries
          .filter((e) => e.path === 'src/a.txt')
          .map((e) => e.flags.stage)
          .sort((a, b) => a - b);
        expect(srcStages).toEqual([1, 2, 3]);
      });
    });

    describe('When a fast-forward merge brings a change outside the pattern', () => {
      it('Then the excluded path is recorded skip-worktree and left off disk', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'base-a\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'base-b\n');
        await add(ctx, ['src/a.txt', 'docs/b.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'FEATURE-b\n');
        await add(ctx, ['docs/b.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await enableSparseSrcOnly(ctx);
        await ctx.fs.rm(`${ctx.layout.workDir}/docs/b.txt`);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature', fastForward: 'only' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        const index = await readIndex(ctx);
        expect(index.entries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree).toBe(true);
        expect(index.entries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(false);
      });
    });
  });
});

describe('asMergeDirtyError (direct)', () => {
  describe('Given a CHECKOUT_OVERWRITE_DIRTY error', () => {
    describe('When asMergeDirtyError maps it', () => {
      it('Then returns WORKING_TREE_DIRTY carrying the same classes', () => {
        // Arrange
        const original = checkoutOverwriteDirty({
          localChanges: ['x.txt' as FilePath],
          untracked: [],
        });

        // Act
        const result = asMergeDirtyError(original);

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        const data = (result as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.localChanges).toEqual(['x.txt']);
          expect(data.untracked).toEqual([]);
        }
      });
    });
  });

  describe('Given a TsgitError with a different code', () => {
    describe('When asMergeDirtyError maps it', () => {
      it('Then returns the original error unchanged', () => {
        // Arrange
        const original = new TsgitError({ code: 'NOTHING_TO_COMMIT' });

        // Act
        const result = asMergeDirtyError(original);

        // Assert
        expect(result).toBe(original);
      });
    });
  });

  describe('Given a non-TsgitError value', () => {
    describe('When asMergeDirtyError maps it', () => {
      it('Then returns it unchanged', () => {
        // Arrange
        const original = new Error('boom');

        // Act
        const result = asMergeDirtyError(original);

        // Assert
        expect(result).toBe(original);
      });
    });
  });
});

describe('merge — post-merge hook', () => {
  const hookedCtx = (runner: MemoryHookRunner): ReturnType<typeof createMemoryContext> =>
    createMemoryContext({ hooks: runner });

  describe('Given a fast-forwardable target', () => {
    describe('When merge fast-forwards', () => {
      it('Then post-merge fires once with the squash flag off', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = hookedCtx(runner);
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        const postMerge = runner.calls.filter((c) => c.name === 'post-merge');
        expect(postMerge).toHaveLength(1);
        expect(postMerge[0]?.args).toEqual(['0']);
      });
    });
  });

  describe('Given diverged histories with non-conflicting paths', () => {
    describe('When merge makes a clean true-merge', () => {
      it('Then post-merge fires once with the squash flag off', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = hookedCtx(runner);
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'base\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'theirs' });
        await checkout(ctx, { rev: 'theirs' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm\n');
        await add(ctx, ['m.txt']);
        await commit(ctx, { message: 'theirs-add', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a\n');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'ours-add', author });

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('merge');
        const postMerge = runner.calls.filter((c) => c.name === 'post-merge');
        expect(postMerge).toHaveLength(1);
        expect(postMerge[0]?.args).toEqual(['0']);
      });
    });
  });

  describe('Given a target equal to HEAD', () => {
    describe('When merge is up-to-date', () => {
      it('Then post-merge does not fire', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = hookedCtx(runner);
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c = await commit(ctx, { message: 'first', author });

        // Act
        const result = await mergeRun(ctx, { rev: c.id });

        // Assert
        expect(result.kind).toBe('up-to-date');
        expect(runner.calls.some((call) => call.name === 'post-merge')).toBe(false);
      });
    });
  });

  describe('Given conflicting modifications to the same file', () => {
    describe('When merge conflicts', () => {
      it('Then post-merge does not fire', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = hookedCtx(runner);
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

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(runner.calls.some((call) => call.name === 'post-merge')).toBe(false);
      });
    });
  });

  describe('Given a post-merge hook that exits non-zero on a clean merge', () => {
    describe('When merge runs', () => {
      it('Then the merge result still returns (informational hook)', async () => {
        // Arrange
        const runner = new MemoryHookRunner({
          'post-merge': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'noisy' },
        });
        const ctx = hookedCtx(runner);
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(result.kind).toBe('fast-forward');
      });
    });
  });
});

// ── Slice 4 tests ──────────────────────────────────────────────────────────────

describe('merge — add-add content merge (slice 4, end-to-end)', () => {
  describe('Given two branches adding the same path with overlapping text', () => {
    describe('When merge runs', () => {
      it('Then the worktree file contains the content-merged marker bytes (not ours blob)', async () => {
        // Arrange — both branches add f.txt (unrelated histories: no common base),
        // with overlapping text that will conflict.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'OURS-VERSION\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'ours-root', author });

        const theirsBlobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('THEIRS-VERSION\n'),
          id: '' as ObjectId,
        });
        const { writeTree } = await import('../../../../src/application/primitives/write-tree.js');
        const { createCommit: createCommitPrim } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const theirsTreeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, theirsBlobId),
        ]);
        const theirsCommitId = await createCommitPrim(ctx, {
          tree: theirsTreeId,
          parents: [],
          author,
          committer: author,
          message: 'theirs-root',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/theirs' as RefName, theirsCommitId, {
          reflogMessage: 'branch: Created from seed',
        });

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert — conflict kind and worktree carries marker bytes
        expect(result.kind).toBe('conflict');
        const onDisk = await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt`);
        expect(onDisk).toContain('<<<<<<<');
        expect(onDisk).toContain('=======');
        expect(onDisk).toContain('>>>>>>>');
        expect(onDisk).toContain('OURS-VERSION');
        expect(onDisk).toContain('THEIRS-VERSION');
      });
    });
  });

  describe('Given two branches adding the same path as symlinks with different targets', () => {
    describe('When merge runs', () => {
      it('Then the worktree keeps ours symlink (bare add-add fallback)', async () => {
        // Arrange — both sides add a symlink at the same path (no common base)
        const ctx = createMemoryContext();
        await init(ctx);

        // Build ours commit: symlink 'link' → 'target-ours'
        const oursBlobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('target-ours'),
          id: '' as ObjectId,
        });
        const { writeTree } = await import('../../../../src/application/primitives/write-tree.js');
        const { createCommit: createCommitPrim } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const oursTreeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.SYMLINK, 'link' as FilePath, oursBlobId),
        ]);
        const oursCommitId = await createCommitPrim(ctx, {
          tree: oursTreeId,
          parents: [],
          author,
          committer: author,
          message: 'ours-root',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/main' as RefName, oursCommitId, {
          reflogMessage: 'branch: Created',
        });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        // Place the ours symlink on disk and stage it (a real checkout tracks it).
        await ctx.fs.symlink('target-ours', `${ctx.layout.workDir}/link`);
        await add(ctx, ['link']);

        // Build theirs commit: symlink 'link' → 'target-theirs'
        const theirsBlobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('target-theirs'),
          id: '' as ObjectId,
        });
        const theirsTreeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.SYMLINK, 'link' as FilePath, theirsBlobId),
        ]);
        const theirsCommitId = await createCommitPrim(ctx, {
          tree: theirsTreeId,
          parents: [],
          author,
          committer: author,
          message: 'theirs-root',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/theirs' as RefName, theirsCommitId, {
          reflogMessage: 'branch: Created from seed',
        });

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert — bare add-add: ours symlink remains
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.conflicts[0]?.type).toBe('add-add');
        const target = await ctx.fs.readlink(`${ctx.layout.workDir}/link`);
        expect(target).toBe('target-ours');
      });
    });
  });
});

describe('merge — distinct-types conflict (slice 4, end-to-end)', () => {
  const buildUnrelatedCommit = async (
    ctx: ReturnType<typeof createMemoryContext>,
    branchName: string,
    entries: Array<{ name: string; content: string; mode: string }>,
  ): Promise<void> => {
    const { writeTree } = await import('../../../../src/application/primitives/write-tree.js');
    const { createCommit: createCommitPrim } = await import(
      '../../../../src/application/primitives/create-commit.js'
    );
    const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
    const treeEntries = await Promise.all(
      entries.map(async ({ name, content, mode }) => {
        const id = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode(content),
          id: '' as ObjectId,
        });
        return treeEntry(mode as never, name as FilePath, id);
      }),
    );
    const treeId = await writeTree(ctx, treeEntries);
    const commitId = await createCommitPrim(ctx, {
      tree: treeId,
      parents: [],
      author,
      committer: author,
      message: `${branchName}-root`,
      extraHeaders: [],
    });
    await updateRef(ctx, `refs/heads/${branchName}` as RefName, commitId, {
      reflogMessage: 'branch: Created from seed',
    });
  };

  describe('Given ours adds a regular file and theirs adds a symlink at the same path', () => {
    describe('When merge runs', () => {
      it('Then ours regular bytes are at f.txt~HEAD, theirs symlink is at f.txt, index has stage 2 at f.txt~HEAD and stage 3 at f.txt', async () => {
        // Arrange — ours adds regular file f.txt, theirs adds symlink f.txt → some-target
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'ours-regular-content\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'ours-root', author });

        await buildUnrelatedCommit(ctx, 'theirs', [
          { name: 'f.txt', content: 'some-target', mode: FILE_MODE.SYMLINK },
        ]);

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert — conflict reported
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.conflicts[0]?.type).toBe('distinct-types');

        // Regular file at f.txt~HEAD (ours regular side renamed)
        const oursContent = await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt~HEAD`);
        expect(oursContent).toBe('ours-regular-content\n');

        // Symlink at original path f.txt pointing to 'some-target'
        const linkTarget = await ctx.fs.readlink(`${ctx.layout.workDir}/f.txt`);
        expect(linkTarget).toBe('some-target');

        // Index: stage 2 at f.txt~HEAD (ours), stage 3 at f.txt (theirs)
        const index = await readIndex(ctx);
        const oursEntry = index.entries.find((e) => e.path === ('f.txt~HEAD' as FilePath));
        const theirsEntry = index.entries.find((e) => e.path === 'f.txt');
        expect(oursEntry?.flags.stage).toBe(2);
        expect(theirsEntry?.flags.stage).toBe(3);
      });
    });
  });

  describe('Given ours adds a symlink and theirs adds a regular file at the same path', () => {
    describe('When merge runs', () => {
      it('Then theirs regular bytes are at f.txt~theirs, ours symlink is at f.txt, index has stage 2 at f.txt and stage 3 at f.txt~theirs', async () => {
        // Arrange — ours adds symlink f.txt → some-target, theirs adds regular file f.txt
        const ctx = createMemoryContext();
        await init(ctx);

        // Set up ours root commit with a symlink
        const { writeTree } = await import('../../../../src/application/primitives/write-tree.js');
        const { createCommit: createCommitPrim } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const oursBlobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('some-target'),
          id: '' as ObjectId,
        });
        const oursTreeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.SYMLINK, 'f.txt' as FilePath, oursBlobId),
        ]);
        const oursCommitId = await createCommitPrim(ctx, {
          tree: oursTreeId,
          parents: [],
          author,
          committer: author,
          message: 'ours-root',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/main' as RefName, oursCommitId, {
          reflogMessage: 'branch: Created',
        });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        // Place ours symlink on disk and stage it (a real checkout tracks it).
        await ctx.fs.symlink('some-target', `${ctx.layout.workDir}/f.txt`);
        await add(ctx, ['f.txt']);

        await buildUnrelatedCommit(ctx, 'theirs', [
          { name: 'f.txt', content: 'theirs-regular-content\n', mode: FILE_MODE.REGULAR },
        ]);

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert — conflict reported
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.conflicts[0]?.type).toBe('distinct-types');

        // Regular file at f.txt~theirs (theirs' regular side renamed)
        const theirsContent = await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt~theirs`);
        expect(theirsContent).toBe('theirs-regular-content\n');

        // Symlink at original path f.txt pointing to 'some-target' (ours)
        const linkTarget = await ctx.fs.readlink(`${ctx.layout.workDir}/f.txt`);
        expect(linkTarget).toBe('some-target');

        // Index: stage 2 at f.txt (ours), stage 3 at f.txt~theirs (theirs)
        const index = await readIndex(ctx);
        const oursEntry = index.entries.find((e) => e.path === 'f.txt');
        const theirsEntry = index.entries.find((e) => e.path === ('f.txt~theirs' as FilePath));
        expect(oursEntry?.flags.stage).toBe(2);
        expect(theirsEntry?.flags.stage).toBe(3);
      });
    });
  });

  describe('Given ours adds a file whose blob is missing and theirs adds a symlink at the same path', () => {
    describe('When merge runs', () => {
      it('Then it rejects with OBJECT_NOT_FOUND and the file at the path keeps its bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'ours-regular-content\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'ours-root', author });
        await buildUnrelatedCommit(ctx, 'theirs', [
          { name: 'f.txt', content: 'some-target', mode: FILE_MODE.SYMLINK },
        ]);
        const oursBlob = (await readIndex(ctx)).entries.find((e) => e.path === 'f.txt')?.id;
        if (oursBlob === undefined) throw new Error('expected an indexed blob');
        await ctx.fs.rm(looseObjectPath(ctx.layout.gitDir, oursBlob));
        const sut = mergeRun;

        // Act
        const outcome = await sut(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        }).then(
          () => undefined,
          (e: unknown) => e as TsgitError,
        );

        // Assert
        expect(outcome?.data).toMatchObject({ code: 'OBJECT_NOT_FOUND', id: oursBlob });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt`)).toBe('ours-regular-content\n');
      });
    });
  });
});

describe('merge — labels threading (slice 4)', () => {
  describe('Given ours and theirs add the same path (unrelated histories)', () => {
    describe('When merge runs with rev=feature', () => {
      it('Then conflict markers carry HEAD and feature labels', async () => {
        // Arrange — two unrelated commits adding the same file with different content
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'OURS-CONTENT\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'ours-root', author });

        const theirsBlobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('THEIRS-CONTENT\n'),
          id: '' as ObjectId,
        });
        const { writeTree } = await import('../../../../src/application/primitives/write-tree.js');
        const { createCommit: createCommitPrim } = await import(
          '../../../../src/application/primitives/create-commit.js'
        );
        const { updateRef } = await import('../../../../src/application/primitives/update-ref.js');
        const theirsTreeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, theirsBlobId),
        ]);
        const theirsCommitId = await createCommitPrim(ctx, {
          tree: theirsTreeId,
          parents: [],
          author,
          committer: author,
          message: 'theirs-root',
          extraHeaders: [],
        });
        await updateRef(ctx, 'refs/heads/feature' as RefName, theirsCommitId, {
          reflogMessage: 'branch: Created from seed',
        });

        // Act
        await mergeRun(ctx, { rev: 'feature', author, allowUnrelatedHistories: true });

        // Assert — conflict markers use HEAD and feature labels
        const onDisk = await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt`);
        expect(onDisk).toContain('<<<<<<< HEAD\n');
        expect(onDisk).toContain('>>>>>>> feature\n');
      });
    });
  });
});

// A merged tree carrying a hostile name reaches the writers for the first time here:
// the gate must refuse it before any blob is read or any bytes are written.
describe('validateConflictWritePaths (direct)', () => {
  const conflictOf = (over: Partial<MergeConflict>): MergeConflict =>
    ({ path: 'p' as FilePath, ...over }) as MergeConflict;
  const refusalOf = (conflict: MergeConflict): unknown => {
    try {
      validateConflictWritePaths(posixIndexPathRules, conflict);
    } catch (err) {
      return (err as TsgitError).data;
    }
    return undefined;
  };

  describe.each([
    ['.', "'.' segment rejected"],
    ['..', "'..' segment rejected"],
  ])('Given a conflict path named "%s"', (path, reason) => {
    describe('When the conflict path is validated', () => {
      it('Then it throws INVALID_INDEX_ENTRY', () => {
        // Arrange
        const sut = refusalOf;
        const conflict = conflictOf({
          path: path as FilePath,
          type: 'add-add',
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.REGULAR,
        });

        // Act
        const result = sut(conflict);

        // Assert
        expect(result).toEqual({
          code: 'INVALID_INDEX_ENTRY',
          reason,
          offset: NO_PARSER_OFFSET,
        });
      });
    });
  });

  // A conflict's path still reaches `.git/index` via `conflictsToIndexEntries`
  // even when no mode can be derived.
  describe('Given a hostile-named conflict carrying conflictContent but no mode on any field', () => {
    describe('When the conflict path is validated', () => {
      it('Then it throws INVALID_INDEX_ENTRY', () => {
        // Arrange
        const sut = refusalOf;
        const conflict = conflictOf({
          path: '..' as FilePath,
          type: 'content',
          conflictContent: new TextEncoder().encode('marker-bytes\n'),
        });

        // Act
        const result = sut(conflict);

        // Assert
        expect(result).toEqual({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'..' segment rejected",
          offset: NO_PARSER_OFFSET,
        });
      });
    });
  });
});

describe('merge ORIG_HEAD', () => {
  type Ctx = ReturnType<typeof createMemoryContext>;

  const origHeadPath = (ctx: Ctx): string => `${ctx.layout.gitDir}/ORIG_HEAD`;

  const commitFile = async (ctx: Ctx, name: string, message: string): Promise<ObjectId> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, name);
    await add(ctx, [name]);
    return (await commit(ctx, { message, author })).id;
  };

  const seedBase = async (ctx: Ctx): Promise<ObjectId> => {
    await init(ctx);
    return commitFile(ctx, 'a.txt', 'base');
  };

  /** main = base, feature = base + b.txt; HEAD on main. */
  const featureAhead = async (ctx: Ctx): Promise<{ main: ObjectId; feature: ObjectId }> => {
    const main = await seedBase(ctx);
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    const feature = await commitFile(ctx, 'b.txt', 'on-feature');
    await checkout(ctx, { rev: 'main' });
    return { main, feature };
  };

  /** feature = base, main = base + c.txt; HEAD on main. */
  const mainAhead = async (ctx: Ctx): Promise<{ main: ObjectId }> => {
    await seedBase(ctx);
    await branchCreate(ctx, { name: 'feature' });
    return { main: await commitFile(ctx, 'c.txt', 'on-main') };
  };

  /** Both branches add a different file; HEAD on main. */
  const diverged = async (ctx: Ctx): Promise<{ main: ObjectId }> => {
    await featureAhead(ctx);
    return { main: await commitFile(ctx, 'c.txt', 'on-main') };
  };

  describe('Given the target is the current HEAD commit', () => {
    describe('When merge reports up-to-date', () => {
      it('Then ORIG_HEAD records HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const main = await seedBase(ctx);

        // Act
        await mergeRun(ctx, { rev: main });

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
      });
    });
  });

  describe('Given the target is an ancestor of HEAD', () => {
    describe('When merge reports up-to-date', () => {
      it('Then ORIG_HEAD records HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { main } = await mainAhead(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
      });
    });
  });

  describe('Given the target is ahead of HEAD', () => {
    describe('When merge fast-forwards', () => {
      it('Then ORIG_HEAD records the pre-merge HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { main } = await featureAhead(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature' });

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
      });
    });

    describe("When merge runs with fastForward 'never'", () => {
      it('Then ORIG_HEAD records the pre-merge HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { main } = await featureAhead(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', fastForward: 'never', author });

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
      });
    });

    describe('When a clean true merge commits', () => {
      it('Then ORIG_HEAD records the pre-merge HEAD and no reflog is written for it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { main } = await diverged(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/logs/ORIG_HEAD`)).toBe(false);
      });
    });
  });

  describe("Given diverged histories and fastForward 'only'", () => {
    describe('When merge refuses', () => {
      it('Then ORIG_HEAD records HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { main } = await diverged(ctx);

        // Act
        await mergeRun(ctx, { rev: 'feature', fastForward: 'only' }).catch(() => undefined);

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
      });
    });
  });

  describe('Given an untracked file the merge would overwrite', () => {
    describe('When merge refuses', () => {
      it('Then ORIG_HEAD records HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { main } = await diverged(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'untracked');

        // Act
        await mergeRun(ctx, { rev: 'feature', author }).catch(() => undefined);

        // Assert
        expect(await ctx.fs.readUtf8(origHeadPath(ctx))).toBe(`${main}\n`);
      });
    });
  });

  describe('Given a rev that does not resolve', () => {
    describe('When merge refuses', () => {
      it('Then ORIG_HEAD is not written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedBase(ctx);

        // Act
        await mergeRun(ctx, { rev: 'nope' }).catch(() => undefined);

        // Assert
        expect(await ctx.fs.exists(origHeadPath(ctx))).toBe(false);
      });
    });
  });

  describe('Given a merge already pending', () => {
    describe('When merge refuses', () => {
      it('Then ORIG_HEAD is not rewritten', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await diverged(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'a'.repeat(40)}\n`);

        // Act
        await mergeRun(ctx, { rev: 'feature', author }).catch(() => undefined);

        // Assert
        expect(await ctx.fs.exists(origHeadPath(ctx))).toBe(false);
      });
    });
  });
});

describe('Given an alternate that fails to load', () => {
  type Ctx = ReturnType<typeof createMemoryContext>;

  const seedDiverged = async (): Promise<{ ctx: Ctx; main: ObjectId }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    const commitFile = async (name: string, message: string): Promise<ObjectId> => {
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, name);
      await add(ctx, [name]);
      return (await commit(ctx, { message, author })).id;
    };
    await commitFile('a.txt', 'base');
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await commitFile('b.txt', 'on-feature');
    await checkout(ctx, { rev: 'main' });
    return { ctx, main: await commitFile('c.txt', 'on-main') };
  };

  describe('When mergeRun targets the current HEAD commit', () => {
    it('Then it rejects with the alternate error before writing anything', async () => {
      // Arrange
      const { ctx, main } = await seedDiverged();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = mergeRun;

      // Act — git's get_merge_parent parses the named object before ORIG_HEAD is written
      const attempt = sut(ctx, { rev: main, author, message: 'm' });

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      const result = await snapshotFiles(ctx);
      expect(result).toEqual(before);
      vi.restoreAllMocks();
    });
  });
});

describe('merge default message', () => {
  const USER_CONFIG = '[user]\n  name = Grace\n  email = grace@example.com\n';

  /** main and feature each add one file over a shared base; HEAD on `branch`. */
  const divergedRepo = async (
    config = '',
    branch = 'main',
  ): Promise<{ readonly ctx: Context; readonly feature: ObjectId }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `${USER_CONFIG}${config}`);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    await commit(ctx, { message: 'base', author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
    await add(ctx, ['b.txt']);
    const feature = (await commit(ctx, { message: 'on-feature', author })).id;
    await checkout(ctx, { rev: 'main' });
    if (branch !== 'main') {
      await branchCreate(ctx, { name: branch });
      await checkout(ctx, { rev: branch });
    }
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
    await add(ctx, ['c.txt']);
    await commit(ctx, { message: 'on-main', author });
    return { ctx, feature };
  };

  const mergedMessage = async (ctx: Context, rev: string): Promise<string> => {
    const result = await mergeRun(ctx, { rev, author });
    if (result.kind !== 'merge') throw new Error(`expected a merge, got ${result.kind}`);
    const merged = await readObject(ctx, result.id);
    if (merged.type !== 'commit') throw new Error('not a commit');
    return merged.data.message;
  };

  describe('Given a local branch merged into main', () => {
    describe('When merged without a message', () => {
      it("Then the message is git's branch title with the destination suppressed", async () => {
        // Arrange
        const { ctx } = await divergedRepo();
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'feature');

        // Assert
        expect(result).toBe("Merge branch 'feature'\n");
      });
    });
  });

  describe('Given a local branch merged into a branch git does not suppress', () => {
    describe('When merged without a message', () => {
      it('Then the title names the destination', async () => {
        // Arrange
        const { ctx } = await divergedRepo('', 'topic');
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'feature');

        // Assert
        expect(result).toBe("Merge branch 'feature' into topic\n");
      });
    });
  });

  describe('Given the branch named by its full ref', () => {
    describe('When merged without a message', () => {
      it('Then the title quotes the name as given', async () => {
        // Arrange
        const { ctx } = await divergedRepo();
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'refs/heads/feature');

        // Assert
        expect(result).toBe("Merge branch 'refs/heads/feature'\n");
      });
    });
  });

  describe('Given a lightweight tag at the feature tip', () => {
    describe('When merged without a message', () => {
      it('Then the title names the tag', async () => {
        // Arrange
        const { ctx } = await divergedRepo();
        await tagCreate(ctx, { name: 'lt', target: 'feature' });
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'lt');

        // Assert
        expect(result).toBe("Merge tag 'lt'\n");
      });
    });
  });

  describe('Given an annotated tag at the feature tip', () => {
    describe('When merged without a message', () => {
      it("Then the tag's message follows the title", async () => {
        // Arrange
        const { ctx } = await divergedRepo();
        await tagCreate(ctx, { name: 'at', target: 'feature', message: 'tag body line' });
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'at');

        // Assert
        expect(result).toBe("Merge tag 'at'\n\ntag body line\n");
      });
    });
  });

  describe('Given signed annotated tags at the feature tip', () => {
    const SIGNATURE = '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n';
    const COMMENTED = '# -----BEGIN PGP SIGNATURE-----\n#\n# AAAA\n# -----END PGP SIGNATURE-----\n';
    const TAGGER: AuthorIdentity = { ...author, name: 'T' };

    const signedTag = async (ctx: Context, feature: ObjectId, tagger?: AuthorIdentity) => {
      const tag = await writeObject(ctx, {
        type: 'tag',
        id: '' as ObjectId,
        data: {
          object: feature,
          objectType: 'commit',
          tagName: 'st',
          message: 'signed body\n',
          gpgSignature: SIGNATURE,
          extraHeaders: [],
          ...(tagger === undefined ? {} : { tagger }),
        },
      });
      await seedRef(ctx, 'refs/tags/st' as RefName, tag, { reflogMessage: 'seed' });
    };

    /** A verifier that fails, reporting `report` on the stderr the runner captures. */
    const reportingRunner = (report: string, commands: string[]): CommandRunner => ({
      run: async (request) => {
        commands.push(request.command);
        return { exitCode: 1, stdout: new Uint8Array(0), stderr: new TextEncoder().encode(report) };
      },
    });

    describe('When one with a tagger is merged and no verifier can run', () => {
      it('Then the commented signature follows the message', async () => {
        // Arrange
        const { ctx, feature } = await divergedRepo();
        await signedTag(ctx, feature, TAGGER);
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'st');

        // Assert
        expect(result).toBe(`Merge tag 'st'\n\nsigned body\n\n${COMMENTED}`);
      });
    });

    describe('When one without a tagger is merged', () => {
      it('Then the commented signature notes the failed verification', async () => {
        // Arrange
        const { ctx, feature } = await divergedRepo();
        await signedTag(ctx, feature);
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'st');

        // Assert
        expect(result).toBe(
          `Merge tag 'st'\n\nsigned body\n\n${COMMENTED}# gpg verification failed.\n`,
        );
      });
    });

    describe('When one with a tagger is merged under a configured gpg.program', () => {
      it("Then that verifier's report is commented beneath the signature", async () => {
        // Arrange
        const { ctx: base, feature } = await divergedRepo('[gpg]\n  program = stub-gpg\n');
        const commands: string[] = [];
        const ctx: Context = { ...base, command: reportingRunner('gpg: stub\n', commands) };
        await signedTag(ctx, feature, TAGGER);
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'st');

        // Assert
        expect(result).toBe(`Merge tag 'st'\n\nsigned body\n\n${COMMENTED}# gpg: stub\n`);
        expect(commands).toEqual(['stub-gpg']);
      });
    });
  });

  describe.each([
    ['a plain armor', '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n'],
    [
      'an armor holding bytes that are not UTF-8',
      '-----BEGIN PGP SIGNATURE-----\nComment: caf\uDCE9\uDCE9\n\nAAAA\n-----END PGP SIGNATURE-----\n',
    ],
  ])(
    'Given a signed annotated tag with a tagger and %s under a configured gpg.program',
    (_label, SIGNATURE) => {
      describe('When it is merged', () => {
        it('Then the verifier is fed the tag object without its signature', async () => {
          // Arrange
          const { ctx: base, feature } = await divergedRepo('[gpg]\n  program = stub-gpg\n');
          const fed: string[] = [];
          const ctx: Context = {
            ...base,
            command: {
              run: async (request) => {
                fed.push(new TextDecoder().decode(request.stdin));
                return { exitCode: 1, stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
              },
            },
          };
          const tag = await writeObject(ctx, {
            type: 'tag',
            id: '' as ObjectId,
            data: {
              object: feature,
              objectType: 'commit',
              tagName: 'st',
              message: 'signed body\n',
              gpgSignature: SIGNATURE,
              extraHeaders: [],
              tagger: { ...author, name: 'T' },
            },
          });
          await seedRef(ctx, 'refs/tags/st' as RefName, tag, { reflogMessage: 'seed' });
          const sut = mergedMessage;

          // Act
          await sut(ctx, 'st');

          // Assert
          expect(fed).toEqual([
            `object ${feature}\ntype commit\ntag st\ntagger T <ada@example.com> 1700000000 +0000\n\nsigned body\n`,
          ]);
        });
      });
    },
  );

  describe('Given an annotated tag signed with ssh', () => {
    const SSH_SIGNATURE = '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n';
    const SSH_COMMENTED =
      '# -----BEGIN SSH SIGNATURE-----\n# AAAA\n# -----END SSH SIGNATURE-----\n';

    const sshTaggedRepo = async (config: string) => {
      const { ctx: base, feature } = await divergedRepo(config);
      const commands: string[] = [];
      const ctx: Context = {
        ...base,
        command: {
          run: async (request) => {
            commands.push(request.command);
            const step = request.args?.includes('find-principals') ? 'search' : 'check';
            return {
              exitCode: 1,
              stdout: new Uint8Array(0),
              stderr: new TextEncoder().encode(`${step}: stub\n`),
            };
          },
        },
      };
      const tag = await writeObject(ctx, {
        type: 'tag',
        id: '' as ObjectId,
        data: {
          object: feature,
          objectType: 'commit',
          tagName: 'st',
          message: 'signed body\n',
          gpgSignature: SSH_SIGNATURE,
          extraHeaders: [],
          tagger: { ...author, name: 'T' },
        },
      });
      await seedRef(ctx, 'refs/tags/st' as RefName, tag, { reflogMessage: 'seed' });
      return { ctx, commands };
    };

    describe('When it is merged and no allowed signers file is configured', () => {
      it('Then the failed verification is noted and no verifier runs', async () => {
        // Arrange
        const { ctx, commands } = await sshTaggedRepo('[gpg "ssh"]\n  program = stub-keygen\n');
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'st');

        // Assert
        expect(result).toBe(
          `Merge tag 'st'\n\nsigned body\n\n${SSH_COMMENTED}# gpg verification failed.\n`,
        );
        expect(commands).toEqual([]);
      });
    });

    describe('When it is merged and an allowed signers file is configured', () => {
      it('Then both verifier runs are recorded beneath the signature, the search first', async () => {
        // Arrange
        const { ctx, commands } = await sshTaggedRepo(
          '[gpg "ssh"]\n  program = stub-keygen\n  allowedSignersFile = /signers\n',
        );
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'st');

        // Assert
        expect(result).toBe(
          `Merge tag 'st'\n\nsigned body\n\n${SSH_COMMENTED}# search: stub\n# check: stub\n`,
        );
        expect(commands).toEqual(['stub-keygen', 'stub-keygen']);
      });
    });
  });

  describe('Given a signed annotated tag that carries a signature header for another hash', () => {
    describe('When it is merged under a configured gpg.program', () => {
      it('Then the verifier is fed the tag object without that header and without its signature', async () => {
        // Arrange
        const { ctx: base, feature } = await divergedRepo('[gpg]\n  program = stub-gpg\n');
        const fed: string[] = [];
        const ctx: Context = {
          ...base,
          command: {
            run: async (request) => {
              fed.push(new TextDecoder().decode(request.stdin));
              return { exitCode: 1, stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
            },
          },
        };
        const tag = await writeObject(ctx, {
          type: 'tag',
          id: '' as ObjectId,
          data: {
            object: feature,
            objectType: 'commit',
            tagName: 'st',
            message: 'signed body\n',
            gpgSignature: '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n',
            extraHeaders: [
              { key: 'gpgsig-sha256', value: 'a\nb' },
              { key: 'other', value: 'x' },
            ],
            tagger: { ...author, name: 'T' },
          },
        });
        await seedRef(ctx, 'refs/tags/st' as RefName, tag, { reflogMessage: 'seed' });
        const sut = mergedMessage;

        // Act
        await sut(ctx, 'st');

        // Assert
        expect(fed).toEqual([
          `object ${feature}\ntype commit\ntag st\ntagger T <ada@example.com> 1700000000 +0000\nother x\n\nsigned body\n`,
        ]);
      });
    });
  });

  describe('Given signed and unsigned annotated tags on diverged commits', () => {
    const SIGNATURE = '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n';

    const annotatedTag = async (
      ctx: Context,
      name: string,
      target: ObjectId,
      signature?: string,
      message: string = `${name} body\r\nline\n`,
    ): Promise<string> => {
      const tag = await writeObject(ctx, {
        type: 'tag',
        id: '' as ObjectId,
        data: {
          object: target,
          objectType: 'commit',
          tagName: name,
          message,
          extraHeaders: [],
          ...(signature === undefined ? {} : { gpgSignature: signature }),
        },
      });
      await seedRef(ctx, `refs/tags/${name}` as RefName, tag, { reflogMessage: 'seed' });
      return new TextDecoder().decode((await readRawObject(ctx, tag)).content);
    };

    /** `feature` tagged `st` (signed) and `ut` (unsigned); `other` off main's parent tagged `so` (signed). */
    const taggedRepo = async () => {
      const { ctx, feature } = await divergedRepo();
      await branchCreate(ctx, { name: 'other', startPoint: 'main~1' });
      await checkout(ctx, { rev: 'other' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d.txt`, 'd');
      await add(ctx, ['d.txt']);
      const other = (await commit(ctx, { message: 'on-other', author })).id;
      await checkout(ctx, { rev: 'main' });
      const st = await annotatedTag(ctx, 'st', feature, SIGNATURE);
      await annotatedTag(ctx, 'ut', feature);
      const so = await annotatedTag(ctx, 'so', other, SIGNATURE);
      return { ctx, st, so };
    };

    const mergeHeaders = async (ctx: Context, rev: string | ReadonlyArray<string>) => {
      const result = await mergeRun(ctx, { rev, author });
      if (result.kind !== 'merge') throw new Error(`expected a merge, got ${result.kind}`);
      const merged = await readObject(ctx, result.id);
      if (merged.type !== 'commit') throw new Error('not a commit');
      return merged.data.extraHeaders;
    };

    describe('When the signed tag is merged', () => {
      it('Then the merge commit carries the tag object as a mergetag header', async () => {
        // Arrange
        const { ctx, st } = await taggedRepo();
        const sut = mergeHeaders;

        // Act
        const result = await sut(ctx, 'st');

        // Assert
        expect(result).toEqual([{ key: 'mergetag', value: st.slice(0, -1) }]);
      });
    });

    describe('When a signed tag whose message holds a byte that is not UTF-8 is merged', () => {
      it('Then the mergetag header holds no U+FFFD', async () => {
        // Arrange
        const { ctx, feature } = await divergedRepo();
        await annotatedTag(ctx, 'raw', feature, SIGNATURE, 'caf\uDCE9\n');
        const sut = mergeHeaders;

        // Act
        const result = await sut(ctx, 'raw');

        // Assert
        expect(result.map((header) => header.key)).toEqual(['mergetag']);
        expect(result[0]?.value).not.toContain('\uFFFD');
      });
    });

    describe('When the unsigned tag is merged', () => {
      it('Then the merge commit carries no mergetag header', async () => {
        // Arrange
        const { ctx } = await taggedRepo();
        const sut = mergeHeaders;

        // Act
        const result = await sut(ctx, 'ut');

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When both signed tags are merged as an octopus', () => {
      it('Then one mergetag header follows per tag parent, in parent order', async () => {
        // Arrange
        const { ctx, st, so } = await taggedRepo();
        const sut = mergeHeaders;

        // Act
        const result = await sut(ctx, ['so', 'st']);

        // Assert
        expect(result).toEqual([
          { key: 'mergetag', value: so.slice(0, -1) },
          { key: 'mergetag', value: st.slice(0, -1) },
        ]);
      });
    });

    describe("When a signed tag naming HEAD's commit is merged alongside a branch", () => {
      it("Then HEAD's parent carries that tag", async () => {
        // Arrange
        const { ctx } = await taggedRepo();
        const head = await annotatedTag(
          ctx,
          'ht',
          await resolveRef(ctx, 'HEAD' as RefName),
          SIGNATURE,
        );
        const sut = mergeHeaders;

        // Act
        const result = await sut(ctx, ['ht', 'feature']);

        // Assert
        expect(result).toEqual([{ key: 'mergetag', value: head.slice(0, -1) }]);
      });
    });

    describe.each([
      [['st', 'feature'], 1],
      [['feature', 'st'], 0],
    ])('When %j name the same commit', (rev, count) => {
      it(`Then the first name decides: ${count} mergetag header`, async () => {
        // Arrange
        const { ctx } = await taggedRepo();
        const sut = mergeHeaders;

        // Act
        const result = await sut(ctx, rev);

        // Assert
        expect(result).toHaveLength(count);
      });
    });
  });

  describe('Given refs outside the labelled namespaces', () => {
    describe('When an annotated tag is merged through one without a message', () => {
      it('Then the title names a tag by that ref and its message follows', async () => {
        // Arrange
        const { ctx } = await divergedRepo();
        const tag = await tagCreate(ctx, { name: 'at', target: 'feature', message: 'body' });
        await seedRef(ctx, 'refs/custom/at' as RefName, tag.id, { reflogMessage: 'seed' });
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'refs/custom/at');

        // Assert
        expect(result).toBe("Merge tag 'refs/custom/at'\n\nbody\n");
      });
    });

    describe('When a commit is merged through one without a message', () => {
      it('Then the title names a commit by that ref', async () => {
        // Arrange
        const { ctx, feature } = await divergedRepo();
        await seedRef(ctx, 'refs/custom/c' as RefName, feature, { reflogMessage: 'seed' });
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'refs/custom/c');

        // Assert
        expect(result).toBe("Merge commit 'refs/custom/c'\n");
      });
    });
  });

  describe('Given a remote-tracking branch at the feature tip', () => {
    describe('When merged without a message', () => {
      it('Then the title names the remote-tracking branch', async () => {
        // Arrange
        const { ctx, feature } = await divergedRepo();
        await seedRef(ctx, 'refs/remotes/origin/feature' as RefName, feature, {
          reflogMessage: 'seed',
        });
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'origin/feature');

        // Assert
        expect(result).toBe("Merge remote-tracking branch 'origin/feature'\n");
      });
    });
  });

  describe('Given the feature commit named by a full and an abbreviated id', () => {
    describe.each([
      ['full', (id: string) => id],
      ['abbreviated', (id: string) => id.slice(0, 7)],
    ])('When merged by its %s id without a message', (_label, name) => {
      it('Then the title names the commit as given', async () => {
        // Arrange
        const { ctx, feature } = await divergedRepo();
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, name(feature));

        // Assert
        expect(result).toBe(`Merge commit '${name(feature)}'\n`);
      });
    });
  });

  describe('Given merge.suppressDest patterns', () => {
    describe.each([
      ['a glob matching the destination', '[merge]\n  suppressDest = top*\n', 'topic', ''],
      [
        'a pattern list replacing the defaults',
        '[merge]\n  suppressDest = x\n',
        'main',
        ' into main',
      ],
      ['an empty value clearing them', '[merge]\n  suppressDest =\n', 'main', ' into main'],
      [
        'an empty value clearing the patterns before it',
        '[merge]\n  suppressDest = main\n  suppressDest =\n',
        'main',
        ' into main',
      ],
      [
        'several patterns and no empty value',
        '[merge]\n  suppressDest = main\n  suppressDest = x\n  suppressDest = y\n',
        'main',
        '',
      ],
      ['a glob that does not cross a slash', '[merge]\n  suppressDest = a*\n', 'a/b', ' into a/b'],
    ])('When merging into a branch under %s', (_label, config, branch, into) => {
      it('Then the destination is named only when no pattern matches', async () => {
        // Arrange
        const { ctx } = await divergedRepo(config, branch);
        const sut = mergedMessage;

        // Act
        const result = await sut(ctx, 'feature');

        // Assert
        expect(result).toBe(`Merge branch 'feature'${into}\n`);
      });
    });
  });

  describe('Given a valueless merge.suppressDest', () => {
    describe('When merging', () => {
      it('Then it refuses with the missing value before merging', async () => {
        // Arrange
        const { ctx } = await divergedRepo('[merge]\n  suppressDest\n');
        const sut = mergeRun;

        // Act
        const error = await sut(ctx, { rev: 'feature', author }).catch((e: unknown) => e);

        // Assert
        expect((error as TsgitError).data).toMatchObject({
          code: 'CONFIG_MISSING_VALUE',
          key: 'merge.suppressdest',
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a valueless merge.suppressDest and a caller message', () => {
    describe('When merging', () => {
      it('Then it refuses with the missing value although no title is formatted', async () => {
        // Arrange
        const { ctx } = await divergedRepo('[merge]\n  suppressDest\n');
        const sut = mergeRun;

        // Act
        const error = await sut(ctx, { rev: 'feature', message: 'custom', author }).catch(
          (e: unknown) => e,
        );

        // Assert
        expect((error as TsgitError).data).toMatchObject({
          code: 'CONFIG_MISSING_VALUE',
          key: 'merge.suppressdest',
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a merge that conflicts', () => {
    describe('When merged without a message', () => {
      it("Then MERGE_MSG carries git's title and the conflicted paths block", async () => {
        // Arrange
        const { ctx } = await divergedRepo();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'theirs');
        await add(ctx, ['z.txt']);
        await commit(ctx, { message: 'z theirs', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'ours');
        await add(ctx, ['z.txt']);
        await commit(ctx, { message: 'z ours', author });
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: 'feature', author });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
        expect(result).toBe("Merge branch 'feature'\n\n# Conflicts:\n#\tz.txt\n");
      });
    });
  });
});

describe('merge — several heads (octopus)', () => {
  const t: AuthorIdentity = {
    name: 't',
    email: 't@t',
    timestamp: 1_700_000_000,
    timezoneOffset: '+0000',
  };

  const commitFile = async (
    ctx: Context,
    name: string,
    message: string,
    content = `${message}\n`,
  ): Promise<void> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, content);
    await add(ctx, [name]);
    await commit(ctx, { message, author: t, committer: t });
  };

  const branchFromMain = async (ctx: Context, name: string): Promise<void> => {
    await checkout(ctx, { rev: 'main' });
    await branchCreate(ctx, { name });
    await checkout(ctx, { rev: name });
  };

  /** Branches d1 and d2 each add a file on top of `main`, which stays put. */
  const seedSubsumed = async (): Promise<Context> => {
    const ctx = await seedOctopus();
    for (const branch of ['d1', 'd2']) {
      await branchFromMain(ctx, branch);
      await commitFile(ctx, branch, branch);
    }
    await checkout(ctx, { rev: 'main' });
    return ctx;
  };

  /** e1 and e2 edit the two ends of `f`; main adds `n`. */
  const seedContentMerge = async (): Promise<Context> => {
    const ctx = await seedOctopus();
    await commitFile(ctx, 'f', 'f', '1\n2\n3\n4\n5\n');
    await branchFromMain(ctx, 'e1');
    await commitFile(ctx, 'f', 'e1', '1x\n2\n3\n4\n5\n');
    await branchFromMain(ctx, 'e2');
    await commitFile(ctx, 'f', 'e2', '1\n2\n3\n4\n5x\n');
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, 'n', 'n');
    return ctx;
  };

  /** git's `a` root, branches b1..b3 each adding a file, and `main` adding `m`. */
  const seedOctopus = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx, { initialBranch: 'main' });
    await commitFile(ctx, 'a', 'a');
    for (const branch of ['b1', 'b2', 'b3']) {
      await checkout(ctx, { rev: 'main' });
      await branchCreate(ctx, { name: branch });
      await checkout(ctx, { rev: branch });
      await commitFile(ctx, branch, branch);
    }
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, 'm', 'm');
    return ctx;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given main diverged from three branches each adding a file', () => {
    describe('When merge is given the three branches', () => {
      it("Then it records git's four-parent octopus commit", async () => {
        // Arrange
        const ctx = await seedOctopus();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['b1', 'b2', 'b3'], author: t, committer: t });

        // Assert
        expect(result).toEqual({
          kind: 'merge',
          id: '3a190b784608ad6ceffc1b205eaa24f613617157',
          branch: 'refs/heads/main',
          parents: [
            'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
            '099642b15be68830b2a3d06dbb08b13534567c1c',
            '8719829563f48c78fd4165d900aa0a54fb6bdeff',
            '98e88f839ec08b2e04df0771afde7428eb955d07',
          ],
        });
      });

      it("Then HEAD and main log git's octopus reflog note", async () => {
        // Arrange
        const ctx = await seedOctopus();
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: ['b1', 'b2', 'b3'], author: t, committer: t });

        // Assert
        const expected = "merge b1 b2 b3: Merge made by the 'octopus' strategy.";
        expect((await readReflog(ctx, 'HEAD' as RefName)).at(-1)?.message).toBe(expected);
        expect((await readReflog(ctx, 'refs/heads/main' as RefName)).at(-1)?.message).toBe(
          expected,
        );
      });
    });
  });

  describe('Given a detached HEAD at main', () => {
    describe('When merge is given two branches', () => {
      it('Then HEAD stays detached at the octopus titled into HEAD', async () => {
        // Arrange
        const ctx = await seedOctopus();
        await checkout(ctx, { rev: 'main', detach: true });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['b1', 'b2'], author: t, committer: t });

        // Assert
        const id = (result as { id: ObjectId }).id;
        expect(result).toMatchObject({ kind: 'merge', branch: undefined });
        expect(await getRefStore(ctx).resolveDirect('HEAD' as RefName)).toEqual({
          kind: 'direct',
          id,
        });
        const made = await readObject(ctx, id);
        expect(made.type === 'commit' && made.data.message).toBe(
          "Merge branches 'b1' and 'b2' into HEAD\n",
        );
        expect((await readReflog(ctx, 'HEAD' as RefName)).at(-1)?.message).toBe(
          "merge b1 b2: Merge made by the 'octopus' strategy.",
        );
      });
    });

    describe('When merge is given two branches with fastForward only', () => {
      it('Then it refuses NON_FAST_FORWARD on HEAD', async () => {
        // Arrange
        const ctx = await seedOctopus();
        await checkout(ctx, { rev: 'main', detach: true });
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: ['b1', 'b2'], fastForward: 'only' }).catch(
          (error: unknown) => error,
        );

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'NON_FAST_FORWARD',
          ref: 'HEAD',
          local: 'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
          remote: '099642b15be68830b2a3d06dbb08b13534567c1c',
        });
      });
    });
  });

  describe('Given heads git reduces before merging', () => {
    describe('When merge runs', () => {
      it.each([
        {
          label: 'a repeated head is merged once',
          seed: seedOctopus,
          rev: ['b1', 'b1', 'b2'],
          fastForward: undefined,
          id: 'a9bbb2c7c121999bda8fc80625b414dfd9d57cd5',
          parents: [
            'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
            '099642b15be68830b2a3d06dbb08b13534567c1c',
            '8719829563f48c78fd4165d900aa0a54fb6bdeff',
          ],
          reflog: "merge b1 b2: Merge made by the 'octopus' strategy.",
        },
        {
          label: 'HEAD among the heads leaves a two-head ort merge',
          seed: seedOctopus,
          rev: ['b1', 'main'],
          fastForward: undefined,
          id: '77f25f73336092205293a7c932c699c11a2659d0',
          parents: [
            'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
            '099642b15be68830b2a3d06dbb08b13534567c1c',
          ],
          reflog: "merge b1: Merge made by the 'ort' strategy.",
        },
        {
          label: 'a HEAD both heads reach is not recorded as a parent',
          seed: seedSubsumed,
          rev: ['d1', 'd2'],
          fastForward: undefined,
          id: 'b94f914ae6cd5880358f3f2738cdcefa9463f2d9',
          parents: [
            'a1e87a94c5228a21ea2146d19917e7fea800678a',
            'be3c439e351b2e50144366ebf444b7785ffe04e9',
          ],
          reflog: "merge d1 d2: Merge made by the 'octopus' strategy.",
        },
        {
          label: 'a HEAD both heads reach is kept as a parent under fastForward never',
          seed: seedSubsumed,
          rev: ['d1', 'd2'],
          fastForward: 'never',
          id: '14f1f5a41fef6107b95c6b9700017c669865bbe3',
          parents: [
            'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
            'a1e87a94c5228a21ea2146d19917e7fea800678a',
            'be3c439e351b2e50144366ebf444b7785ffe04e9',
          ],
          reflog: "merge d1 d2: Merge made by the 'octopus' strategy.",
        },
        {
          label: 'edits to both ends of one file merge cleanly',
          seed: seedContentMerge,
          rev: ['e1', 'e2'],
          fastForward: undefined,
          id: '6779c7fffcf1cf60685188bdd0082e7589318159',
          parents: [
            '09910812416cb55bf314e4bbfdf7987e4576e446',
            '8e8dd0bb0b3b482044815c42aeda0e52d91b09a7',
            'a0191d1120e251331bc42ec660adcf79da0cd74a',
          ],
          reflog: "merge e1 e2: Merge made by the 'octopus' strategy.",
        },
      ] as const)(
        'Then $label, as git records it',
        async ({ seed, rev, fastForward, id, parents, reflog }) => {
          // Arrange
          const ctx = await seed();
          const sut = mergeRun;

          // Act
          const result = await sut(ctx, {
            rev,
            author: t,
            committer: t,
            ...(fastForward === undefined ? {} : { fastForward }),
          });

          // Assert
          expect(result).toEqual({ kind: 'merge', id, branch: 'refs/heads/main', parents });
          expect((await readReflog(ctx, 'HEAD' as RefName)).at(-1)?.message).toBe(reflog);
        },
      );
    });
  });

  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  /** Math.random values that draw each character of `names`, in order. */
  const drawsOf = (...names: ReadonlyArray<string>): number[] =>
    names.flatMap((name) => [...name].map((ch) => (ALPHABET.indexOf(ch) + 0.5) / ALPHABET.length));
  const scriptDraws = (...names: ReadonlyArray<string>): void => {
    const draws = drawsOf(...names);
    vi.spyOn(Math, 'random').mockImplementation(() => draws.shift() ?? 0);
  };
  const LABELLED_M = '<<<<<<< .merge_file_AAAAAA\nm2\n=======\nc1\n>>>>>>> .merge_file_BBBBBB\n';

  /** c1 rewrites `m` one way; main then rewrites it another. */
  const seedConflicting = async (): Promise<Context> => {
    const ctx = await seedOctopus();
    await branchFromMain(ctx, 'c1');
    await commitFile(ctx, 'm', 'c1');
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, 'm', 'm2');
    return ctx;
  };

  const MAIN_M2 = '22cb5f2099b7f48e95e0eb659e0686300bef355b';

  describe('Given b1 carries a backslash path and c1 conflicts with main', () => {
    const seedBackslashB1 = async (): Promise<Context> => {
      const ctx = await seedConflicting();
      const b1 = await resolveRef(ctx, 'refs/heads/b1' as RefName);
      const b1Commit = (await readObject(ctx, b1)) as {
        readonly data: { readonly tree: ObjectId };
      };
      const b1Tree = (await readObject(ctx, b1Commit.data.tree)) as {
        readonly entries: ReadonlyArray<TreeEntry>;
      };
      const tree = await writeTreeMod.writeTree(ctx, [
        ...b1Tree.entries,
        treeEntry(FILE_MODE.REGULAR, 'x\\y', await writeBlob(ctx, 'backslash\n')),
      ]);
      const { createCommit } = await import(
        '../../../../src/application/primitives/create-commit.js'
      );
      const moved = await createCommit(ctx, {
        tree,
        parents: [b1],
        author: t,
        committer: t,
        message: 'b1 backslash',
        extraHeaders: [],
      });
      await seedRef(ctx, 'refs/heads/b1' as RefName, moved, { reflogMessage: 'seed' });
      return ctx;
    };

    describe('When merge runs under Windows path syntax', () => {
      it('Then it refuses with the backslash reason and writes nothing', async () => {
        // Arrange
        const ctx = await seedBackslashB1();
        const sut = mergeRun;

        // Act
        const caught = await sut(
          { ...ctx, windowsPathSyntax: true },
          { rev: ['b1', 'b2', 'c1'], author: t, committer: t },
        ).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: 'backslash rejected under Windows path syntax',
        });
        expect((await resolveRef(ctx, 'HEAD' as RefName)) as string).toBe(MAIN_M2);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/x\\y`)).toBe(false);
      });
    });
  });

  describe.each([
    ['c1', ['c1']],
    ['b1 and c1', ['b1', 'c1']],
  ])('Given merging %s conflicts', (_label, rev) => {
    describe.each([
      ['by default', {}, ''],
      ['never fast-forwarding', { fastForward: 'never' as const }, 'no-ff'],
    ])('When merge runs %s', (_mode, extra, expected) => {
      it("Then MERGE_MODE records git's fast-forward mode", async () => {
        // Arrange
        const ctx = await seedConflicting();
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev, author: t, committer: t, ...extra });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MODE`);
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given the last head conflicts with main', () => {
    describe('When merge is given b1, b2 and c1', () => {
      it('Then it stops with the conflict, MERGE_HEAD listing every head', async () => {
        // Arrange
        const ctx = await seedConflicting();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t });

        // Assert
        expect(result).toEqual({
          kind: 'conflict',
          conflicts: [{ path: 'm', type: 'content' }],
          mergeHead: '099642b15be68830b2a3d06dbb08b13534567c1c',
          origHead: MAIN_M2,
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(
          '099642b15be68830b2a3d06dbb08b13534567c1c\n' +
            '8719829563f48c78fd4165d900aa0a54fb6bdeff\n' +
            '5aca2a7136ad8e26f39781e1260fcafa44cc35cb\n',
        );
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          "Merge branches 'b1', 'b2' and 'c1'\n\n# Conflicts:\n#\tm\n",
        );
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(MAIN_M2);
      });

      it("Then the index holds git's merged entries and m's three stages", async () => {
        // Arrange
        const ctx = await seedConflicting();
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t });

        // Assert
        const result = (await readIndex(ctx)).entries.map(
          (e) => `${e.id} ${e.flags.stage}\t${e.path}`,
        );
        expect(result).toEqual([
          '78981922613b2afb6025042ff6bd878ac1994e85 0\ta',
          'c9c6af7f78bc47490dbf3e822cf2f3c24d4b9061 0\tb1',
          'e6bfff5c1d0f0ecd501552b43a1e13d8008abc31 0\tb2',
          '28ce6a8b26aa170e1de65536fe8abe1832bd3242 1\tm',
          '08bb2331e777f431177c40df6841c0034f89fb58 2\tm',
          'ae9304576a6ec3419b231b2b9c8e33a06f97f9fb 3\tm',
        ]);
      });

      it('Then the working tree holds the merged files and m with conflict markers', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC');
        const ctx = await seedConflicting();
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t });

        // Assert
        const read = (name: string) => ctx.fs.readUtf8(`${ctx.layout.workDir}/${name}`);
        expect(await read('b1')).toBe('b1\n');
        expect(await read('b2')).toBe('b2\n');
        expect(await read('m')).toBe(LABELLED_M);
      });
    });
  });

  describe('Given c1 conflicting with main', () => {
    describe('When merge runs with the resolve strategy', () => {
      it('Then m carries the scripted temporary-file labels', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC');
        const ctx = await seedConflicting();
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: 'c1', strategy: 'resolve', author: t, committer: t });

        // Assert
        const read = (name: string) => ctx.fs.readUtf8(`${ctx.layout.workDir}/${name}`);
        expect(await read('m')).toBe(LABELLED_M);
      });
    });
  });

  describe('Given the first head conflicts with main', () => {
    describe('When merge is given c1, b1 and b2', () => {
      it('Then the octopus fails at c1 and nothing changes', async () => {
        // Arrange
        const ctx = await seedConflicting();
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: ['c1', 'b1', 'b2'], author: t, committer: t }).catch(
          (error: unknown) => error,
        );

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'OCTOPUS_MERGE_FAILED',
          head: 'c1',
          reason: 'conflict-before-last-head',
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(MAIN_M2);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b1`)).toBe(false);
      });
    });
  });

  describe('Given a change staged on main', () => {
    describe('When merge is given two heads', () => {
      it("Then octopus fails on the index that differs from HEAD, as git's diff-index does", async () => {
        // Arrange
        const ctx = await seedOctopus();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s`, 's\n');
        await add(ctx, ['s']);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: ['b1', 'b2'], author: t, committer: t }).catch(
          (error: unknown) => error,
        );

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'MERGE_STRATEGY_FAILED',
          strategy: 'octopus',
        });
      });
    });
  });

  describe('Given heads main cannot fast-forward to', () => {
    describe('When merge is given two heads with fastForward only', () => {
      it('Then it refuses as a non-fast-forward', async () => {
        // Arrange
        const ctx = await seedOctopus();
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: ['b1', 'b2'], fastForward: 'only' }).catch(
          (error: unknown) => error,
        );

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'NON_FAST_FORWARD',
          ref: 'refs/heads/main',
          local: 'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
          remote: '099642b15be68830b2a3d06dbb08b13534567c1c',
        });
      });
    });
  });

  describe('Given heads that all name main itself', () => {
    describe('When merge is given them', () => {
      it('Then it is up to date', async () => {
        // Arrange
        const ctx = await seedOctopus();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['main', 'main'] });

        // Assert
        expect(result).toEqual({
          kind: 'up-to-date',
          id: 'a0565ce1b30ed961ef194231a4cc8b508d620fbb',
        });
      });
    });
  });

  const removeAndCommit = async (ctx: Context, name: string, message: string): Promise<void> => {
    await rm(ctx, [name]);
    await commit(ctx, { message, author: t, committer: t });
  };

  describe('Given g1 deletes a file main kept', () => {
    describe('When merge is given g1 and b1', () => {
      it('Then it fast-forwards to g1, merges b1, and records the deletion as git does', async () => {
        // Arrange
        const ctx = await seedOctopus();
        await branchFromMain(ctx, 'g1');
        await removeAndCommit(ctx, 'a', 'g1');
        await checkout(ctx, { rev: 'main' });
        const info = vi.fn();
        const sut = mergeRun;

        // Act
        const result = await sut(
          { ...ctx, logger: { ...ctx.logger, info } },
          { rev: ['g1', 'b1'], author: t, committer: t },
        );

        // Assert
        expect(result).toEqual({
          kind: 'merge',
          id: 'e9353cac3a95b8edfb25bd309c018a27f066e932',
          branch: 'refs/heads/main',
          parents: [
            '5d8416e204352240d506f677caed3debbb30fe8f',
            '099642b15be68830b2a3d06dbb08b13534567c1c',
          ],
        });
        expect(info.mock.calls.map(([line]) => line)).toEqual([
          'Fast-forwarding to: g1',
          'Trying simple merge with b1',
        ]);
      });
    });
  });

  describe('Given the last head deletes a file main modified', () => {
    describe('When merge is given b1 and h1', () => {
      it('Then m stays unmerged at stages 1 and 2 with our bytes in the working tree', async () => {
        // Arrange
        const ctx = await seedOctopus();
        await branchFromMain(ctx, 'h1');
        await removeAndCommit(ctx, 'm', 'h1');
        await checkout(ctx, { rev: 'main' });
        await commitFile(ctx, 'm', 'm3');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['b1', 'h1'], author: t, committer: t });

        // Assert
        expect(result.kind === 'conflict' ? result.conflicts : []).toEqual([
          { path: 'm', type: 'modify-delete' },
        ]);
        const index = (await readIndex(ctx)).entries.map(
          (e) => `${e.id} ${e.flags.stage}\t${e.path}`,
        );
        expect(index.slice(2)).toEqual([
          '28ce6a8b26aa170e1de65536fe8abe1832bd3242 1\tm',
          'e5c9ce9248c688a566f3d03be31d0097edb96443 2\tm',
        ]);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/m`)).toBe('m3\n');
      });
    });
  });

  describe('Given the last head modifies a file main deleted', () => {
    describe('When merge is given b1 and k1', () => {
      it('Then m stays unmerged at stages 1 and 3 and absent from the working tree', async () => {
        // Arrange
        const ctx = await seedOctopus();
        await branchFromMain(ctx, 'k1');
        await commitFile(ctx, 'm', 'k1', 'k\n');
        await checkout(ctx, { rev: 'main' });
        await removeAndCommit(ctx, 'm', 'rm');
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: ['b1', 'k1'], author: t, committer: t });

        // Assert
        const index = (await readIndex(ctx)).entries.map(
          (e) => `${e.id} ${e.flags.stage}\t${e.path}`,
        );
        expect(index.slice(2)).toEqual([
          '28ce6a8b26aa170e1de65536fe8abe1832bd3242 1\tm',
          'b68fde2a051d9af2fe3ff4c96c0898e5a3212e4d 3\tm',
        ]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/m`)).toBe(false);
      });
    });
  });

  describe('Given an earlier head deletes a file and the last head conflicts', () => {
    describe('When merge is given g1, b2 and c1', () => {
      it('Then the deletion reaches the working tree and the index', async () => {
        // Arrange
        const ctx = await seedConflicting();
        await branchFromMain(ctx, 'g1');
        await removeAndCommit(ctx, 'a', 'g1');
        await checkout(ctx, { rev: 'main' });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['g1', 'b2', 'c1'], author: t, committer: t });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a`)).toBe(false);
        const paths = (await readIndex(ctx)).entries.map((entry) => entry.path);
        expect(paths).toEqual(['b2', 'm', 'm', 'm']);
      });
    });
  });

  describe('Given a sparse repo whose out-of-pattern file is present on disk and an octopus that conflicts on its last head', () => {
    const SPARSE_WARNING =
      'The following paths are not up to date and were left despite sparse patterns:\n\tdocs/x\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.';

    const seedSparseConflict = async (warn: (message: string) => void) => {
      const base = await seedConflicting();
      const ctx = { ...base, logger: { warn } };
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/x`, 'x\n');
      await add(ctx, ['docs/x']);
      await commit(ctx, { message: 'docs', author: t, committer: t });
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n/src/\n');
      await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'true' });
      return ctx;
    };

    const skipBitOf = async (ctx: Context, path: string): Promise<boolean | undefined> =>
      (await readIndex(ctx)).entries.find((e) => e.path === path)?.flags.skipWorktree;

    describe('When the octopus stops and the file is clean', () => {
      it('Then the file is removed and its entry is skip-worktree, with no warning', async () => {
        // Arrange
        const warn = vi.fn();
        const ctx = await seedSparseConflict(warn);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/x`)).toBe(false);
        expect(await skipBitOf(ctx, 'docs/x')).toBe(true);
        expect(warn).not.toHaveBeenCalled();
      });
    });

    describe('When the octopus stops and the file holds local changes', () => {
      it('Then the file is kept, its entry is not skip-worktree, and one warning names it', async () => {
        // Arrange
        const warn = vi.fn();
        const ctx = await seedSparseConflict(warn);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/x`, 'dirty\n');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs/x`)).toBe('dirty\n');
        expect(await skipBitOf(ctx, 'docs/x')).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(SPARSE_WARNING);
      });
    });
  });

  describe('Given an octopus left a conflict on its last head', () => {
    describe('When the conflict is resolved and committed', () => {
      it("Then the commit records HEAD and every MERGE_HEAD line as git's commit does", async () => {
        // Arrange
        const ctx = await seedConflicting();
        await mergeRun(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m`, 'r\n');
        await add(ctx, ['m']);
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'Merge branches', author: t, committer: t });

        // Assert
        expect(result.id).toBe('f1e6d6a0c610f4cc8fe6829cbd74d266eb6214dd');
      });
    });
  });
});

describe('merge — the index before the strategy runs', () => {
  describe('Given a change staged on a path the fast-forward leaves alone', () => {
    describe('When merge fast-forwards', () => {
      it('Then the staged entry and its file survive, as git two-way checkout keeps them', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        const c2 = await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'staged');
        await add(ctx, ['a.txt']);
        const stagedId = (await readIndex(ctx)).entries.find((e) => e.path === 'a.txt')?.id;
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'feature' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c2.id);
        expect((await readIndex(ctx)).entries.find((e) => e.path === 'a.txt')?.id).toBe(stagedId);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('staged');
      });
    });
  });

  describe('Given a file dir staged on main where the fast-forward target holds dir/x', () => {
    const seed = async (ignorecase: 'unset' | 'true') => {
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'f');
      await add(ctx, ['f']);
      await commit(ctx, { message: 'first', author });
      await branchCreate(ctx, { name: 'tgt' });
      await checkout(ctx, { rev: 'tgt' });
      await ctx.fs.mkdir(`${ctx.layout.workDir}/dir`);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dir/x`, 'x');
      await add(ctx, ['dir/x']);
      const target = await commit(ctx, { message: 'second', author });
      await checkout(ctx, { rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dir`, 's');
      await add(ctx, ['dir']);
      if (ignorecase === 'true') {
        await updateConfigEntries(ctx, [{ section: 'core', key: 'ignorecase', value: 'true' }]);
      }
      return { ctx, target };
    };

    describe('When ignorecase is true and merge fast-forwards', () => {
      it('Then the merge fast-forwards, dir leaves the index and dir/x is written', async () => {
        // Arrange
        const { ctx, target } = await seed('true');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'tgt' });

        // Assert
        expect(result.kind).toBe('fast-forward');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(target.id);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['dir/x', 'f']);
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/dir`)).isDirectory).toBe(true);
      });
    });

    describe('When ignorecase is unset and merge fast-forwards', () => {
      it('Then it refuses dir as untracked and HEAD stays', async () => {
        // Arrange
        const { ctx } = await seed('unset');
        const before = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: 'tgt' }).catch((error: unknown) => error);

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: [],
          untracked: ['dir'],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(before);
      });
    });
  });

  describe('Given a change staged on a path the fast-forward changes', () => {
    describe('When merge fast-forwards', () => {
      it('Then it refuses the staged path and moves nothing', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c1 = await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'b');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'staged');
        await add(ctx, ['a.txt']);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: 'feature' }).catch((error: unknown) => error);

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c1.id);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('staged');
      });
    });
  });

  describe('Given a change staged on a path a true merge leaves alone', () => {
    describe('When merge runs', () => {
      it('Then it refuses the staged path before writing anything, as git index_has_changes does', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s.txt`, 's');
        await add(ctx, ['a.txt', 's.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        const c3 = await commit(ctx, { message: 'third', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s.txt`, 'staged');
        await add(ctx, ['s.txt']);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: 'feature', author, committer: author }).catch(
          (error: unknown) => error,
        );

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['s.txt'],
          untracked: [],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c3.id);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/s.txt`)).toBe('staged');
      });
    });
  });

  describe('Given a staged submodule move under a .gitmodules ignoring it entirely', () => {
    describe('When a true merge runs', () => {
      it('Then the merge commit carries the staged gitlink, as git commits the index it kept', async () => {
        // Arrange
        const { ctx, child } = await withSubmodule();
        await ctx.fs.writeUtf8(
          `${ctx.layout.workDir}/.gitmodules`,
          '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = all\n',
        );
        await add(ctx, ['.gitmodules']);
        await commit(ctx, { message: 'ignore all', author });
        await branchCreate(ctx, { name: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/o.txt`, 'o');
        await add(ctx, ['o.txt']);
        await commit(ctx, { message: 'main-add', author });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/p.txt`, 'p');
        await add(ctx, ['p.txt']);
        await commit(ctx, { message: 'side-add', author });
        await checkout(ctx, { rev: 'main' });
        const moved = await advanceSubmodule(ctx, child);
        await stageGitlinkAt(ctx, 'sub', moved);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author, committer: author });

        // Assert
        expect(result.kind).toBe('merge');
        const index = (await readIndex(ctx)).entries;
        expect(index.find((entry) => entry.path === 'sub')?.id).toBe(moved);
        expect(index.find((entry) => entry.path === 'p.txt')).toBeDefined();
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const committed = await flattenEscapedTree(ctx, await commitTreeOf(ctx, tip));
        expect(committed.entries.get('sub' as FilePath)?.id).toBe(moved);
      });
    });
  });

  describe('Given a submodule removed from the index under a .gitmodules ignoring it entirely', () => {
    describe('When a true merge runs', () => {
      it('Then the merge commit records the removal, as git commits the index it kept', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(
          `${ctx.layout.workDir}/.gitmodules`,
          '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = all\n',
        );
        await add(ctx, ['.gitmodules']);
        await commit(ctx, { message: 'ignore all', author });
        await branchCreate(ctx, { name: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/o.txt`, 'o');
        await add(ctx, ['o.txt']);
        await commit(ctx, { message: 'main-add', author });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/p.txt`, 'p');
        await add(ctx, ['p.txt']);
        await commit(ctx, { message: 'side-add', author });
        await checkout(ctx, { rev: 'main' });
        await rm(ctx, ['sub'], { cached: true });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author, committer: author });

        // Assert
        expect(result.kind).toBe('merge');
        expect(
          (await readIndex(ctx)).entries.find((entry) => entry.path === 'sub'),
        ).toBeUndefined();
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const committed = await flattenEscapedTree(ctx, await commitTreeOf(ctx, tip));
        expect(committed.entries.has('sub' as FilePath)).toBe(false);
      });
    });
  });

  describe('Given a staged submodule move under a .gitmodules ignoring it entirely and the resolve strategy allowing the trivial merge', () => {
    describe('When a true merge runs', () => {
      it('Then the trivial attempt yields to the strategy and the commit carries the staged gitlink', async () => {
        // Arrange
        const { ctx, child } = await withSubmodule();
        await ctx.fs.writeUtf8(
          `${ctx.layout.workDir}/.gitmodules`,
          '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = all\n',
        );
        await add(ctx, ['.gitmodules']);
        await commit(ctx, { message: 'ignore all', author });
        await branchCreate(ctx, { name: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/o.txt`, 'o');
        await add(ctx, ['o.txt']);
        await commit(ctx, { message: 'main-add', author });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/p.txt`, 'p');
        await add(ctx, ['p.txt']);
        await commit(ctx, { message: 'side-add', author });
        await checkout(ctx, { rev: 'main' });
        const moved = await advanceSubmodule(ctx, child);
        await stageGitlinkAt(ctx, 'sub', moved);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, {
          rev: 'side',
          author,
          committer: author,
          strategy: ['resolve'],
        });

        // Assert
        expect(result.kind).toBe('merge');
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const committed = await flattenEscapedTree(ctx, await commitTreeOf(ctx, tip));
        expect(committed.entries.get('sub' as FilePath)?.id).toBe(moved);
        expect(await lastReflogLine(ctx, 'HEAD')).toContain(
          "merge side: Merge made by the 'resolve' strategy.",
        );
      });
    });
  });
});

describe('merge — unrelated histories', () => {
  const t: AuthorIdentity = {
    name: 't',
    email: 't@t',
    timestamp: 1_700_000_000,
    timezoneOffset: '+0000',
  };

  const commitFile = async (ctx: Context, name: string): Promise<void> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, `${name}\n`);
    await add(ctx, [name]);
    await commit(ctx, { message: name, author: t, committer: t });
  };

  /** `main` holds `a`; `rel` adds `r` on top of it; `orphan` shares no history with either. */
  const seedUnrelated = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx, { initialBranch: 'main' });
    await commitFile(ctx, 'a');
    await branchCreate(ctx, { name: 'rel' });
    await checkout(ctx, { rev: 'rel' });
    await commitFile(ctx, 'r');
    await checkout(ctx, { rev: 'main' });
    const blob = await writeBlob(ctx, 'o\n');
    const tree = await writeTreeMod.writeTree(ctx, [
      treeEntry(FILE_MODE.REGULAR, 'o' as never, blob),
    ]);
    const orphan = await writeObject(ctx, {
      type: 'commit',
      id: '' as ObjectId,
      data: { tree, parents: [], author: t, committer: t, message: 'o\n', extraHeaders: [] },
    });
    await seedRef(ctx, 'refs/heads/orphan' as RefName, orphan, { reflogMessage: 'seed' });
    return ctx;
  };

  const refusalOf = async (ctx: Context, input: MergeRunInput): Promise<unknown> => {
    const caught = await mergeRun(ctx, input).catch((error: unknown) => error);
    return (caught as TsgitError).data;
  };

  describe.each([
    ['the orphan alone', ['orphan']],
    ['rel and the orphan', ['rel', 'orphan']],
  ])('Given %s', (_label, rev) => {
    describe.each([
      ['by default', {}],
      ['fast-forward only', { fastForward: 'only' as const }],
    ])('When merge runs %s', (_mode, extra) => {
      it('Then it refuses with UNRELATED_HISTORIES after recording ORIG_HEAD', async () => {
        // Arrange
        const ctx = await seedUnrelated();
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = refusalOf;

        // Act
        const result = await sut(ctx, { rev, author: t, committer: t, ...extra });

        // Assert
        expect(result).toEqual({ code: 'UNRELATED_HISTORIES' });
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given the orphan and allowUnrelatedHistories', () => {
    describe('When merge runs', () => {
      it('Then it records a two-parent merge of both roots', async () => {
        // Arrange
        const ctx = await seedUnrelated();
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const orphan = await resolveRef(ctx, 'refs/heads/orphan' as RefName);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, {
          rev: 'orphan',
          allowUnrelatedHistories: true,
          author: t,
          committer: t,
        });

        // Assert
        expect(result).toMatchObject({ kind: 'merge', parents: [head, orphan] });
      });
    });
  });

  describe('Given rel and the orphan and allowUnrelatedHistories', () => {
    describe('When merge runs', () => {
      it("Then the octopus stops at the orphan and leaves git's conflicted merge state", async () => {
        // Arrange
        const ctx = await seedUnrelated();
        const logged: string[] = [];
        const logging = { ...ctx, logger: { error: (line: string) => logged.push(line) } };
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const rel = await resolveRef(ctx, 'refs/heads/rel' as RefName);
        const orphan = await resolveRef(ctx, 'refs/heads/orphan' as RefName);
        const sut = mergeRun;

        // Act
        const result = await sut(logging, {
          rev: ['rel', 'orphan'],
          allowUnrelatedHistories: true,
          author: t,
          committer: t,
        });

        // Assert
        expect(result).toEqual({ kind: 'conflict', conflicts: [], mergeHead: rel, origHead: head });
        expect(logged).toEqual(['Unable to find common commit with orphan']);
        const gitDir = ctx.layout.gitDir;
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_HEAD`)).toBe(`${rel}\n${orphan}\n`);
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe(
          "Merge branches 'rel' and 'orphan'\n\n# Conflicts:\n",
        );
        const paths = (await readIndex(ctx)).entries.map((entry) => entry.path);
        expect(paths).toEqual(['a', 'r']);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/r`)).toBe('r\n');
      });
    });
  });

  describe.each([
    ['never fast-forwarding', { fastForward: 'never' as const }, ['head', 'rel', 'orphan']],
    ['by default', {}, ['rel', 'orphan']],
  ])('Given rel and the orphan merged %s and stopped', (_mode, extra, expected) => {
    describe('When the merge is committed', () => {
      it('Then HEAD stays a parent only under no-ff, and MERGE_MODE goes', async () => {
        // Arrange
        const ctx = await seedUnrelated();
        const tips: Record<string, ObjectId> = {
          head: await resolveRef(ctx, 'HEAD' as RefName),
          rel: await resolveRef(ctx, 'refs/heads/rel' as RefName),
          orphan: await resolveRef(ctx, 'refs/heads/orphan' as RefName),
        };
        const input = { rev: ['rel', 'orphan'], allowUnrelatedHistories: true, ...extra };
        await mergeRun(ctx, { ...input, author: t, committer: t });
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'done', author: t, committer: t });

        // Assert
        const committed = await readObject(ctx, result.id);
        const parents = committed.type === 'commit' ? committed.data.parents : [];
        expect(parents).toEqual(expected.map((name) => tips[name]));
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MODE`)).toBe(false);
      });
    });
  });
});

describe('merge — throwaway tags', () => {
  const TAGGER_CONFIG = '[user]\n  name = Grace\n  email = grace@example.com\n';

  /** main at base; `feature` one commit ahead, tagged by an annotated `v1`. */
  const seedTaggedAhead = async (): Promise<{
    ctx: Context;
    base: ObjectId;
    ahead: ObjectId;
    tag: ObjectId;
  }> => {
    const ctx = createMemoryContext();
    await init(ctx, { initialBranch: 'main' });
    const configPath = `${ctx.layout.gitDir}/config`;
    await ctx.fs.writeUtf8(configPath, `${await ctx.fs.readUtf8(configPath)}${TAGGER_CONFIG}`);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    const base = await commit(ctx, { message: 'base', author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
    await add(ctx, ['b.txt']);
    const ahead = await commit(ctx, { message: 'ahead', author });
    const tag = await tagCreate(ctx, { name: 'v1', target: 'feature', message: 'v1' });
    await checkout(ctx, { rev: 'main' });
    return { ctx, base: base.id, ahead: ahead.id, tag: tag.id };
  };

  /** The tag object also reachable as `refs/tags/other`, with `refs/tags/v1` gone. */
  const renameTag = async (ctx: Context, tag: ObjectId): Promise<void> => {
    await seedRef(ctx, 'refs/tags/other' as RefName, tag, { reflogMessage: 'seed' });
    await tagDelete(ctx, { name: 'v1' });
  };

  describe('Given an annotated tag its own name no longer points at', () => {
    describe('When merge could fast-forward to it', () => {
      it('Then it records a merge commit naming the tag instead', async () => {
        // Arrange
        const { ctx, base, ahead, tag } = await seedTaggedAhead();
        await renameTag(ctx, tag);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'other', author, committer: author });

        // Assert
        expect(result).toMatchObject({ kind: 'merge', parents: [base, ahead] });
        const made = await readObject(ctx, (result as { id: ObjectId }).id);
        expect(made.type === 'commit' && made.data.message).toBe("Merge tag 'other'\n\nv1\n");
      });
    });

    describe('When merge is told fast-forward only', () => {
      it('Then it still fast-forwards', async () => {
        // Arrange
        const { ctx, ahead, tag } = await seedTaggedAhead();
        await renameTag(ctx, tag);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'other', fastForward: 'only' });

        // Assert
        expect(result).toEqual({ kind: 'fast-forward', id: ahead, branch: 'refs/heads/main' });
      });
    });

    describe('When merge is given it with another branch', () => {
      it('Then the octopus keeps HEAD as its first parent', async () => {
        // Arrange
        const { ctx, base, ahead, tag } = await seedTaggedAhead();
        await renameTag(ctx, tag);
        await branchCreate(ctx, { name: 'other-side', startPoint: 'main' });
        await checkout(ctx, { rev: 'other-side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await add(ctx, ['c.txt']);
        const side = await commit(ctx, { message: 'side', author });
        await checkout(ctx, { rev: 'main' });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: ['other', 'other-side'], author, committer: author });

        // Assert
        expect(result).toMatchObject({ kind: 'merge', parents: [base, ahead, side.id] });
      });
    });
  });

  describe('Given an annotated tag whose own name is a lightweight tag of the same commit', () => {
    describe('When merge could fast-forward to it', () => {
      it('Then it records a merge commit', async () => {
        // Arrange
        const { ctx, base, ahead } = await seedTaggedAhead();
        const tagObject = await resolveRef(ctx, 'refs/tags/v1' as RefName);
        await seedRef(ctx, 'refs/tags/other' as RefName, tagObject, { reflogMessage: 'seed' });
        await tagCreate(ctx, { name: 'v1', target: 'feature', force: true });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'other', author, committer: author });

        // Assert
        expect(result).toMatchObject({ kind: 'merge', parents: [base, ahead] });
      });
    });
  });

  describe('Given an annotated tag its own name still points at', () => {
    describe('When merge is given it under another name', () => {
      it('Then it fast-forwards', async () => {
        // Arrange
        const { ctx, ahead, tag } = await seedTaggedAhead();
        await seedRef(ctx, 'refs/tags/other' as RefName, tag, { reflogMessage: 'seed' });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'other', author, committer: author });

        // Assert
        expect(result).toEqual({ kind: 'fast-forward', id: ahead, branch: 'refs/heads/main' });
      });
    });
  });

  describe('Given an annotated tag whose name climbs out of refs/tags back to itself', () => {
    describe('When merge could fast-forward to it', () => {
      it('Then it records a merge commit, as no refname can carry that name', async () => {
        // Arrange
        const { ctx, base, ahead } = await seedTaggedAhead();
        const tag = await writeObject(ctx, {
          type: 'tag',
          id: '' as ObjectId,
          data: {
            object: ahead,
            objectType: 'commit',
            tagName: '../tags/other',
            tagger: author,
            message: 'climbs\n',
            extraHeaders: [],
          },
        });
        await seedRef(ctx, 'refs/tags/other' as RefName, tag, { reflogMessage: 'seed' });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'other', author, committer: author });

        // Assert
        expect(result).toMatchObject({ kind: 'merge', parents: [base, ahead] });
      });
    });
  });

  describe('Given a throwaway tag that conflicts with HEAD', () => {
    describe('When merge stops on the conflict', () => {
      it('Then MERGE_MODE records no-ff', async () => {
        // Arrange
        const { ctx, tag } = await seedTaggedAhead();
        await renameTag(ctx, tag);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'main b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'main b', author });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'other', author, committer: author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MODE`)).toBe('no-ff');
      });
    });
  });
});

describe('merge — rename/rename to two paths', () => {
  const LINES = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n';
  const renameAndEdit = async (ctx: Context, to: string, seven: string): Promise<void> => {
    await rm(ctx, ['f']);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${to}`, LINES.replace('7\n', `${seven}\n`));
    await add(ctx, [to]);
    await commit(ctx, { message: to, author });
  };

  describe('Given both sides rename one file apart and edit the same line', () => {
    describe('When merge runs', () => {
      it('Then the marked merge is staged at both destinations and written to both', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, LINES);
        await add(ctx, ['f']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await renameAndEdit(ctx, 'b', 'SEVEN');
        await checkout(ctx, { rev: 'main' });
        await renameAndEdit(ctx, 'a', 'seven');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        const marked = await ctx.fs.readUtf8(`${ctx.layout.workDir}/a`);
        expect(marked).toContain('<<<<<<<< HEAD:a\nseven\n========\nSEVEN\n>>>>>>>> side:b\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/b`)).toBe(marked);
        const index = await readIndex(ctx);
        const staged = index.entries.filter((e) => e.path === 'a' || e.path === 'b');
        expect(staged.map((e) => [e.path, e.flags.stage])).toEqual([
          ['a', 2],
          ['b', 3],
        ]);
        expect(staged[0]?.id).toBe(staged[1]?.id);
        expect(new TextDecoder().decode((await readBlob(ctx, staged[0]!.id)).content)).toBe(marked);
      });
    });
  });

  describe('Given both sides rename d/f apart while side also adds a symlink', () => {
    describe('When merge runs', () => {
      it('Then d, which neither side keeps, is not recreated for the renamed-away source', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const root = ctx.layout.workDir;
        await init(ctx);
        await ctx.fs.writeUtf8(`${root}/d/f`, LINES);
        await add(ctx, ['d/f']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await rm(ctx, ['d/f']);
        await ctx.fs.writeUtf8(`${root}/b`, LINES);
        await ctx.fs.symlink('b', `${root}/l`);
        await add(ctx, ['b', 'l']);
        await commit(ctx, { message: 'side', author });
        await checkout(ctx, { rev: 'main' });
        await rm(ctx, ['d/f']);
        await ctx.fs.writeUtf8(`${root}/a`, LINES);
        await add(ctx, ['a']);
        await commit(ctx, { message: 'main', author });
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${root}/d`)).toBe(false);
        expect(await ctx.fs.readlink(`${root}/l`)).toBe('b');
      });
    });
  });
});

describe('merge — trees holding a non-UTF-8 path', () => {
  const FF_TXT = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
  const FF_TXT_HEX = 'ff2e747874';
  const VIEW_PATH = '\uFFFD.txt' as FilePath;

  type Row = readonly [name: string | Uint8Array, text: string];

  const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

  const treeOf = async (ctx: Context, rows: ReadonlyArray<Row>): Promise<ObjectId> =>
    writeTreeMod.writeTree(
      ctx,
      await Promise.all(
        rows.map(async ([name, text]) =>
          treeEntry(FILE_MODE.REGULAR, name, await writeBlob(ctx, text)),
        ),
      ),
    );

  const commitOf = async (
    ctx: Context,
    tree: ObjectId,
    ref: string,
    parents: ReadonlyArray<ObjectId>,
  ): Promise<ObjectId> => {
    const { createCommit } = await import(
      '../../../../src/application/primitives/create-commit.js'
    );
    const id = await createCommit(ctx, {
      tree,
      parents,
      author,
      committer: author,
      message: ref,
      extraHeaders: [],
    });
    await seedRef(ctx, `refs/heads/${ref}` as RefName, id, { reflogMessage: 'seed' });
    return id;
  };

  /** main and side fork from a base; the index and HEAD follow main, the work tree is empty. */
  const seedHistory = async (
    base: ReadonlyArray<Row>,
    main: ReadonlyArray<Row>,
    side: ReadonlyArray<Row>,
  ): Promise<{ readonly ctx: Context; readonly root: ObjectId }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    const root = await commitOf(ctx, await treeOf(ctx, base), 'main', []);
    await commitOf(ctx, await treeOf(ctx, side), 'side', [root]);
    await commitOf(ctx, await treeOf(ctx, main), 'main', [root]);
    await reset(ctx, { mode: 'mixed', rev: 'main' });
    return { ctx, root };
  };

  const treeNames = async (ctx: Context, id: ObjectId): Promise<ReadonlyArray<string[]>> => {
    const commitObj = await readObject(ctx, id);
    if (commitObj.type !== 'commit') throw new Error('not a commit');
    const tree = await readObject(ctx, commitObj.data.tree);
    if (tree.type !== 'tree') throw new Error('not a tree');
    return tree.entries.map((e) => [hex(e.nameBytes), e.name]);
  };

  describe('Given main and side change different ASCII files and both carry a non-UTF-8 name untouched', () => {
    describe('When merge runs', () => {
      it('Then the merge commit tree lists the name bytes unchanged', async () => {
        // Arrange
        const { ctx } = await seedHistory(
          [
            ['a', 'a0'],
            ['b', 'b0'],
            [FF_TXT, 'x'],
          ],
          [
            ['a', 'a1'],
            ['b', 'b0'],
            [FF_TXT, 'x'],
          ],
          [
            ['a', 'a0'],
            ['b', 'b1'],
            [FF_TXT, 'x'],
          ],
        );
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        if (result.kind !== 'merge') throw new Error(`unexpected ${result.kind}`);
        expect((await treeNames(ctx, result.id)).map(([bytes]) => bytes)).toEqual([
          '61',
          '62',
          FF_TXT_HEX,
        ]);
      });
    });
  });

  describe('Given twins named by the raw bytes and by their U+FFFD view where side modifies the raw one', () => {
    describe('When merge runs', () => {
      it('Then the merge tree keeps both entries with the modified content on the raw one', async () => {
        // Arrange
        const { ctx } = await seedHistory(
          [
            ['a', 'a0'],
            [FF_TXT, 'x'],
            [VIEW_PATH, 'y'],
          ],
          [
            ['a', 'a1'],
            [FF_TXT, 'x'],
            [VIEW_PATH, 'y'],
          ],
          [
            ['a', 'a0'],
            [FF_TXT, 'x2'],
            [VIEW_PATH, 'y'],
          ],
        );
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        if (result.kind !== 'merge') throw new Error(`unexpected ${result.kind}`);
        const names = (await treeNames(ctx, result.id)).map(([bytes]) => bytes);
        expect(names).toEqual(['61', 'efbfbd2e747874', FF_TXT_HEX]);
        const commitObj = await readObject(ctx, result.id);
        if (commitObj.type !== 'commit') throw new Error('not a commit');
        const flat = await flattenEscapedTree(ctx, commitObj.data.tree);
        const content = async (key: string): Promise<string | undefined> => {
          const id = flat.entries.get(key as FilePath)?.id;
          if (id === undefined) return undefined;
          return new TextDecoder().decode((await readBlob(ctx, id)).content);
        };
        expect(await content('\uDCFF.txt')).toBe('x2');
        expect(await content(VIEW_PATH)).toBe('y');
      });
    });
  });

  describe('Given both sides edit the non-UTF-8 path', () => {
    describe('When merge runs', () => {
      it('Then stages 1, 2 and 3 keep the bytes, no work tree file appears and the descriptor names the view', async () => {
        // Arrange
        const { ctx } = await seedHistory(
          [[FF_TXT, 'base\n']],
          [[FF_TXT, 'ours\n']],
          [[FF_TXT, 'theirs\n']],
        );
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        if (result.kind !== 'conflict') throw new Error(`unexpected ${result.kind}`);
        expect(result.conflicts.map((c) => c.path)).toEqual([VIEW_PATH]);
        const { entries } = await readIndex(ctx);
        expect(entries.map((e) => [e.flags.stage, hex(e.pathBytes ?? new Uint8Array())])).toEqual([
          [1, FF_TXT_HEX],
          [2, FF_TXT_HEX],
          [3, FF_TXT_HEX],
        ]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/${VIEW_PATH}`)).toBe(false);
      });
    });
  });

  describe('Given side adds a directory whose name is .git followed by a raw byte', () => {
    describe('When merge runs', () => {
      it('Then it refuses the path with the HFS reason', async () => {
        // Arrange
        const { ctx, root } = await seedHistory([['a', 'a0']], [['a', 'a1']], [['a', 'a0']]);
        const hostileTree = await treeOf(ctx, [['x', 'x']]);
        const sideTree = await writeTreeMod.writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a', await writeBlob(ctx, 'a0')),
          treeEntry(FILE_MODE.DIRECTORY, Uint8Array.of(0x2e, 0x67, 0x69, 0x74, 0xff), hostileTree),
        ]);
        await commitOf(ctx, sideTree, 'side', [root]);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: 'side', author }).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.git' HFS+ ignorable-codepoint alias rejected",
        });
      });
    });
  });

  describe('Given an outcome whose escaped path is .git followed by a raw byte', () => {
    describe('When writeOutcomeToTree runs', () => {
      it('Then it refuses the path with the HFS reason before writing', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'x');
        const writer = {
          writeBlob: vi.fn(),
          writeBytes: vi.fn(),
          removePath: vi.fn(),
        } as unknown as Parameters<typeof writeOutcomeToTree>[2];
        const sut = writeOutcomeToTree;

        // Act
        const caught = await sut(
          {
            status: 'resolved-known',
            path: '.git\uDCFF/x' as FilePath,
            id,
            mode: FILE_MODE.REGULAR,
          },
          undefined,
          writer,
        ).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.git' HFS+ ignorable-codepoint alias rejected",
        });
      });
    });
  });

  describe('Given a conflict whose escaped path is .git followed by a raw byte', () => {
    describe('When the conflict path is validated', () => {
      it('Then it refuses the path with the HFS reason', () => {
        // Arrange
        const conflict = {
          type: 'content',
          path: '.git\uDCFF/x' as FilePath,
          ourMode: FILE_MODE.REGULAR,
        } as MergeConflict;
        const sut = validateConflictWritePaths;

        // Act
        let caught: unknown;
        try {
          sut(posixIndexPathRules, conflict);
        } catch (err) {
          caught = (err as TsgitError).data;
        }

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.git' HFS+ ignorable-codepoint alias rejected",
        });
      });
    });
  });

  describe('Given side modifies the non-UTF-8 path beside a conflict on another file', () => {
    describe('When merge runs', () => {
      it('Then the stage 0 index entry keeps the raw bytes', async () => {
        // Arrange
        const { ctx } = await seedHistory(
          [
            ['a', 'base\n'],
            [FF_TXT, 'x'],
          ],
          [
            ['a', 'ours\n'],
            [FF_TXT, 'x'],
          ],
          [
            ['a', 'theirs\n'],
            [FF_TXT, 'x2'],
          ],
        );
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: 'side', author });

        // Assert
        const { entries } = await readIndex(ctx);
        const staged = entries.filter((e) => e.flags.stage === 0);
        expect(staged.map((e) => hex(e.pathBytes ?? new Uint8Array()))).toEqual([FF_TXT_HEX]);
      });
    });
  });

  describe('Given sparse checkout excluding the non-UTF-8 path that side modifies beside a conflict', () => {
    describe('When merge runs', () => {
      it('Then the skip-worktree index entry keeps the raw bytes', async () => {
        // Arrange
        const { ctx } = await seedHistory(
          [
            ['a', 'base\n'],
            [FF_TXT, 'x'],
          ],
          [
            ['a', 'ours\n'],
            [FF_TXT, 'x'],
          ],
          [
            ['a', 'theirs\n'],
            [FF_TXT, 'x2'],
          ],
        );
        const { updateCoreConfig } = await import(
          '../../../../src/application/primitives/update-config.js'
        );
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/a\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'ours\n');
        await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'false' });
        const sut = mergeRun;

        // Act
        await sut(ctx, { rev: 'side', author });

        // Assert
        const { entries } = await readIndex(ctx);
        const skipped = entries.filter((e) => e.flags.skipWorktree);
        expect(skipped.map((e) => hex(e.pathBytes ?? new Uint8Array()))).toEqual([FF_TXT_HEX]);
      });
    });
  });

  describe('Given a non-UTF-8 name under a directory d the work tree lacks', () => {
    type Entries = (ctx: Context) => Promise<ReadonlyArray<TreeEntry>>;

    const aOf = async (ctx: Context, text: string): Promise<TreeEntry> =>
      treeEntry(FILE_MODE.REGULAR, 'a', await writeBlob(ctx, text));
    const dOf = async (ctx: Context, text: string): Promise<TreeEntry> =>
      treeEntry(FILE_MODE.DIRECTORY, 'd', await treeOf(ctx, [[FF_TXT, text]]));
    const lOf = async (ctx: Context, mode: FileMode): Promise<TreeEntry> =>
      treeEntry(mode, 'l', await writeBlob(ctx, 'target'));

    /** main and side fork from a base; the index and HEAD follow main, the work tree is empty. */
    const seedEntries = async (base: Entries, main: Entries, side: Entries): Promise<Context> => {
      const ctx = createMemoryContext();
      await init(ctx);
      const treeFrom = async (entries: Entries): Promise<ObjectId> =>
        writeTreeMod.writeTree(ctx, await entries(ctx));
      const root = await commitOf(ctx, await treeFrom(base), 'main', []);
      await commitOf(ctx, await treeFrom(side), 'side', [root]);
      await commitOf(ctx, await treeFrom(main), 'main', [root]);
      await reset(ctx, { mode: 'mixed', rev: 'main' });
      return ctx;
    };

    describe.each([
      ['a symlink', FILE_MODE.SYMLINK],
      ['a regular file', FILE_MODE.REGULAR],
    ] as const)('And side adds %s l', (_kind, linkMode) => {
      describe('When merge conflicts on the name main edits and side deletes', () => {
        it('Then d is not created, as the name is never written', async () => {
          // Arrange
          const ctx = await seedEntries(
            async (c) => [await dOf(c, 'base\n')],
            async (c) => [await dOf(c, 'ours\n')],
            async (c) => [await lOf(c, linkMode)],
          );
          const sut = mergeRun;

          // Act
          const result = await sut(ctx, { rev: 'side', author });

          // Assert
          expect(result.kind).toBe('conflict');
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/d`)).toBe(false);
        });
      });

      describe('When merge resolves the name side edits beside a conflict on a', () => {
        it('Then d is not created, as the name is never written', async () => {
          // Arrange
          const ctx = await seedEntries(
            async (c) => [await aOf(c, 'base\n'), await dOf(c, 'x')],
            async (c) => [await aOf(c, 'ours\n'), await dOf(c, 'x')],
            async (c) => [await aOf(c, 'theirs\n'), await dOf(c, 'x2'), await lOf(c, linkMode)],
          );
          const sut = mergeRun;

          // Act
          const result = await sut(ctx, { rev: 'side', author });

          // Assert
          expect(result.kind).toBe('conflict');
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/d`)).toBe(false);
        });
      });
    });
  });

  describe('Given a conflict on c.txt while side empties directory d of its tracked y', () => {
    /** c.txt conflicts; d holds `rows` per side and the work tree holds main's c.txt and d/y. */
    const seedEmptiedDirectory = async (
      base: ReadonlyArray<Row>,
      main: ReadonlyArray<Row>,
      side: ReadonlyArray<Row>,
    ): Promise<Context> => {
      const ctx = createMemoryContext();
      await init(ctx);
      const rootOf = async (c: string, d: ReadonlyArray<Row>): Promise<ObjectId> =>
        writeTreeMod.writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'c.txt', await writeBlob(ctx, c)),
          treeEntry(FILE_MODE.DIRECTORY, 'd', await treeOf(ctx, d)),
        ]);
      const root = await commitOf(ctx, await rootOf('base\n', base), 'main', []);
      await commitOf(ctx, await rootOf('theirs\n', side), 'side', [root]);
      await commitOf(ctx, await rootOf('ours\n', main), 'main', [root]);
      await reset(ctx, { mode: 'mixed', rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'ours\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d/y`, 'y\n');
      return ctx;
    };

    const checkOutOnlyC = async (ctx: Context): Promise<void> => {
      const { updateCoreConfig } = await import(
        '../../../../src/application/primitives/update-config.js'
      );
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/c.txt\n');
      await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'false' });
    };

    describe('When side adds a non-UTF-8 name in d and merge runs', () => {
      it('Then d stays, as it holds the name the merge records but cannot write', async () => {
        // Arrange
        const ctx = await seedEmptiedDirectory([['y', 'y\n']], [['y', 'y\n']], [[FF_TXT, 'l\n']]);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d/y`)).toBe(false);
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/d`)).isDirectory).toBe(true);
      });
    });

    describe('When side adds a file in d that sparse checkout excludes and merge runs', () => {
      it('Then d is removed, as the excluded file is never written', async () => {
        // Arrange
        const ctx = await seedEmptiedDirectory([['y', 'y\n']], [['y', 'y\n']], [['new', 'n\n']]);
        await checkOutOnlyC(ctx);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d`)).toBe(false);
      });
    });

    describe('When both sides cleanly edit a non-UTF-8 name in d that sparse checkout excludes and merge runs', () => {
      it('Then d is removed, as the excluded merged content is staged, not written', async () => {
        // Arrange
        const ctx = await seedEmptiedDirectory(
          [
            ['y', 'y\n'],
            [FF_TXT, '1\n2\n3\n4\n5\n'],
          ],
          [
            ['y', 'y\n'],
            [FF_TXT, 'O\n2\n3\n4\n5\n'],
          ],
          [[FF_TXT, '1\n2\n3\n4\nT\n']],
        );
        await checkOutOnlyC(ctx);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d`)).toBe(false);
      });
    });
  });
});

describe('merge — file/directory add/add conflict', () => {
  const commitFile = async (ctx: ReturnType<typeof createMemoryContext>): Promise<void> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'file\n');
    await add(ctx, ['f']);
    await commit(ctx, { message: 'adds file f', author });
  };

  const commitDirectory = async (ctx: ReturnType<typeof createMemoryContext>): Promise<void> => {
    await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
    await add(ctx, ['f/x']);
    await commit(ctx, { message: 'adds directory f', author });
  };

  const seed = async (
    onMain: typeof commitFile,
    onSide: typeof commitFile,
  ): Promise<ReturnType<typeof createMemoryContext>> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
    await add(ctx, ['b']);
    await commit(ctx, { message: 'base', author });
    await branchCreate(ctx, { name: 'side' });
    await checkout(ctx, { rev: 'side' });
    await onSide(ctx);
    await checkout(ctx, { rev: 'main' });
    await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
    await onMain(ctx);
    return ctx;
  };

  const stagesOf = async (ctx: ReturnType<typeof createMemoryContext>) =>
    (await readIndex(ctx)).entries.map((e) => [e.path, e.flags.stage]);

  describe('Given HEAD adds file f and the merged branch adds directory f/', () => {
    describe('When merge runs', () => {
      it('Then the file is moved to f~HEAD at stage 2 and the directory entry is staged', async () => {
        // Arrange
        const ctx = await seed(commitFile, commitDirectory);

        // Act
        const result = await mergeRun(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesOf(ctx)).toEqual([
          ['b', 0],
          ['f/x', 0],
          ['f~HEAD', 2],
        ]);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f~HEAD`)).toBe('file\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f/x`)).toBe('x\n');
      });
    });
  });

  describe('Given HEAD adds directory f/ and the merged branch adds file f', () => {
    describe('When merge runs', () => {
      it('Then the file is moved to f~side at stage 3 and the directory entry is staged', async () => {
        // Arrange
        const ctx = await seed(commitDirectory, commitFile);

        // Act
        const result = await mergeRun(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesOf(ctx)).toEqual([
          ['b', 0],
          ['f/x', 0],
          ['f~side', 3],
        ]);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f~side`)).toBe('file\n');
      });
    });
  });
});

describe('merge — file/directory conflict over an edited file', () => {
  const seed = async (): Promise<ReturnType<typeof createMemoryContext>> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
    await add(ctx, ['b']);
    await commit(ctx, { message: 'base', author });
    await branchCreate(ctx, { name: 'side' });
    await checkout(ctx, { rev: 'side' });
    await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
    await add(ctx, ['f/x']);
    await commit(ctx, { message: 'adds directory f', author });
    await checkout(ctx, { rev: 'main' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'file\n');
    await add(ctx, ['f']);
    await commit(ctx, { message: 'adds file f', author });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'LOCAL-EDIT\n');
    return ctx;
  };

  describe('Given HEAD holds file f with an unstaged edit and the merged branch adds directory f/', () => {
    describe('When merge runs', () => {
      it('Then it refuses naming f and leaves the file, the index and HEAD untouched', async () => {
        // Arrange
        const ctx = await seed();
        const headBefore = await resolveRef(ctx, 'HEAD' as RefName);
        const indexBefore = await readIndex(ctx);

        // Act
        let error: unknown;
        try {
          await mergeRun(ctx, { rev: 'side', author });
        } catch (caught) {
          error = caught;
        }

        // Assert
        const data = (error as TsgitError).data;
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        if (data.code === 'WORKING_TREE_DIRTY') {
          expect(data.localChanges).toEqual(['f']);
          expect(data.untracked).toEqual([]);
        }
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('LOCAL-EDIT\n');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(headBefore);
        expect((await readIndex(ctx)).entries.map((e) => [e.path, e.id])).toEqual(
          indexBefore.entries.map((e) => [e.path, e.id]),
        );
      });
    });
  });
});

describe('merge — file replaced by a directory on one side', () => {
  const seed = async (): Promise<ReturnType<typeof createMemoryContext>> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'base\n');
    await add(ctx, ['b', 'f']);
    await commit(ctx, { message: 'base', author });
    await branchCreate(ctx, { name: 'side' });
    await checkout(ctx, { rev: 'side' });
    await rm(ctx, ['f']);
    await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
    await add(ctx, ['f/x']);
    await commit(ctx, { message: 'replaces f with a directory', author });
    await checkout(ctx, { rev: 'main', force: true });
    await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'main\n');
    await add(ctx, ['f']);
    await commit(ctx, { message: 'modifies f', author });
    return ctx;
  };

  const stagesOf = async (ctx: ReturnType<typeof createMemoryContext>) =>
    (await readIndex(ctx)).entries.map((e) => [e.path, e.flags.stage]);

  describe('Given HEAD modifies file f and the merged branch replaces it with directory f/', () => {
    describe('When merge runs', () => {
      it('Then f~HEAD is staged at stages 1 and 2 beside f/x at stage 0', async () => {
        // Arrange
        const ctx = await seed();

        // Act
        const result = await mergeRun(ctx, { rev: 'side', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesOf(ctx)).toEqual([
          ['b', 0],
          ['f/x', 0],
          ['f~HEAD', 1],
          ['f~HEAD', 2],
        ]);
      });
    });
  });

  describe('Given HEAD replaces file f with directory f/ and the merged branch modifies f', () => {
    describe('When merge runs', () => {
      it('Then f~main is staged at stages 1 and 3 beside f/x at stage 0', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await checkout(ctx, { rev: 'side', force: true });

        // Act
        const result = await mergeRun(ctx, { rev: 'main', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesOf(ctx)).toEqual([
          ['b', 0],
          ['f/x', 0],
          ['f~main', 1],
          ['f~main', 3],
        ]);
      });
    });
  });
});

describe('merge — a conflict rename onto an invalid path', () => {
  describe('Given ours holds a directory git/ and the merged branch 1 holds a file git', () => {
    describe('When merge runs', () => {
      it('Then it throws INVALID_INDEX_ENTRY for git~1 and leaves the index and work tree untouched', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/readme.txt`, 'base\n');
        await add(ctx, ['readme.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: '1' });
        await checkout(ctx, { rev: '1' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/git`, 'file\n');
        await add(ctx, ['git']);
        await commit(ctx, { message: 'theirs', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/git`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/git/x`, 'dir\n');
        await add(ctx, ['git/x']);
        await commit(ctx, { message: 'ours', author });
        const indexBefore = (await readIndex(ctx)).entries.map((e) => `${e.path}:${e.flags.stage}`);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: '1', author }).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'git~1' NTFS short name rejected",
        });
        expect((await readIndex(ctx)).entries.map((e) => `${e.path}:${e.flags.stage}`)).toEqual(
          indexBefore,
        );
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/git~1`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/git/x`)).toBe('dir\n');
      });
    });
  });
});

describe('merge — a distinct-types conflict validates each side with the mode it is written with', () => {
  /** Ours is added through the index; theirs is built from objects so a symlink `.gitmodules` can exist at all. */
  const seedSides = async (
    ctx: ReturnType<typeof createMemoryContext>,
    name: string,
    oursIsSymlink: boolean,
  ): Promise<void> => {
    const { createCommit } = await import(
      '../../../../src/application/primitives/create-commit.js'
    );
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/readme.txt`, 'base\n');
    await add(ctx, ['readme.txt']);
    const base = await commit(ctx, { message: 'base', author });
    const readmeEntry = (await readIndex(ctx)).entries[0];
    const theirBlob = await writeObject(ctx, {
      type: 'blob',
      content: new TextEncoder().encode('theirs\n'),
      id: '' as ObjectId,
    });
    const theirTree = await writeTreeMod.writeTree(ctx, [
      treeEntry(FILE_MODE.REGULAR, 'readme.txt' as never, readmeEntry?.id as ObjectId),
      treeEntry(oursIsSymlink ? FILE_MODE.REGULAR : FILE_MODE.SYMLINK, name as never, theirBlob),
    ]);
    const theirCommit = await createCommit(ctx, {
      tree: theirTree,
      parents: [base.id],
      author,
      committer: author,
      message: 'theirs',
      extraHeaders: [],
    });
    await seedRef(ctx, 'refs/heads/1' as RefName, theirCommit, { reflogMessage: 'branch: seed' });
    if (oursIsSymlink) await ctx.fs.symlink('target', `${ctx.layout.workDir}/${name}`);
    else await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'file\n');
    await add(ctx, [name]);
    await commit(ctx, { message: 'ours', author });
  };
  const stagesOf = async (ctx: ReturnType<typeof createMemoryContext>): Promise<string[]> =>
    (await readIndex(ctx)).entries.map((e) => `${e.path}:${e.flags.stage}`);

  describe('Given ours holds a regular .gitmodules and branch 1 holds a symlink .gitmodules', () => {
    describe('When merge runs', () => {
      it('Then it throws INVALID_INDEX_ENTRY and leaves the index and work tree untouched', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedSides(ctx, '.gitmodules', false);
        const indexBefore = await stagesOf(ctx);
        const sut = mergeRun;

        // Act
        const caught = await sut(ctx, { rev: '1', author }).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(caught).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.gitmodules' must not be a symlink",
        });
        expect(await stagesOf(ctx)).toEqual(indexBefore);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/.gitmodules~HEAD`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/.gitmodules`)).toBe('file\n');
      });
    });
  });

  describe('Given ours holds a symlink gitmod and branch 1 holds a regular gitmod', () => {
    describe('When merge runs', () => {
      it('Then the conflict is recorded with the regular side staged at gitmod~1', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedSides(ctx, 'gitmod', true);
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: '1', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesOf(ctx)).toEqual(['gitmod:2', 'gitmod~1:3', 'readme.txt:0']);
      });
    });
  });
});

describe('merge — snapshot of local changes before the strategies', () => {
  const committer: AuthorIdentity = {
    name: 'Bob',
    email: 'bob@example.com',
    timestamp: 1_700_000_100,
    timezoneOffset: '+0000',
  };

  const put = (ctx: Context, path: string, content: string) =>
    ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

  const commitPath = async (ctx: Context, path: string, content: string, message: string) => {
    await put(ctx, path, content);
    await add(ctx, [path]);
    await commit(ctx, { message, author });
  };

  /** main and feature each add one file to a shared base; a.txt is then edited in the work tree. */
  const divergedWithEdit = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await commitPath(ctx, 'a.txt', 'a\n', 'base');
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await commitPath(ctx, 'd.txt', 'd\n', 'on-feature');
    await checkout(ctx, { rev: 'main' });
    await commitPath(ctx, 'c.txt', 'c\n', 'on-main');
    await put(ctx, 'a.txt', 'edited\n');
    return ctx;
  };

  const spyOnSnapshot = () => vi.spyOn(stashMod, 'snapshotLocalChanges');

  const snapshotOf = async (spy: ReturnType<typeof spyOnSnapshot>) =>
    spy.mock.results[0]?.type === 'return' ? await spy.mock.results[0].value : 'not called';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a trivially mergeable pair, every strategy allowing the trivial merge', () => {
    describe('When merge commits', () => {
      it('Then no snapshot is taken', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const spy = spyOnSnapshot();

        // Act
        const result = await mergeRun(ctx, { rev: 'feature', strategy: 'resolve', author });

        // Assert
        expect(result.kind).toBe('merge');
        expect(spy).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given the same pair', () => {
    describe.each([
      ['--no-commit', { commit: false }],
      ['--squash', { squash: true }],
    ])('When merge runs %s with resolve', (_label, extra) => {
      it('Then the snapshot is taken', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const spy = spyOnSnapshot();

        // Act
        await mergeRun(ctx, { rev: 'feature', strategy: 'resolve', author, ...extra });

        // Assert
        expect(await snapshotOf(spy)).toMatch(/^[0-9a-f]{40}$/);
      });
    });

    describe('When merge runs with a strategy that refuses the trivial merge', () => {
      it('Then the snapshot is taken', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const spy = spyOnSnapshot();

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        expect(await snapshotOf(spy)).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });

  describe('Given a clean work tree and a true merge', () => {
    describe('When merge runs', () => {
      it('Then the snapshot finds nothing to record', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        await put(ctx, 'a.txt', 'a\n');
        const spy = spyOnSnapshot();

        // Act
        await mergeRun(ctx, { rev: 'feature', author });

        // Assert
        expect(await snapshotOf(spy)).toBeUndefined();
      });
    });
  });

  describe('Given a local edit and a true merge', () => {
    describe('When merge runs', () => {
      it('Then the snapshot exists before the first strategy starts', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const order: string[] = [];
        const real = stashMod.snapshotLocalChanges;
        vi.spyOn(stashMod, 'snapshotLocalChanges').mockImplementation(async (...args) => {
          const id = await real(...args);
          order.push('snapshot');
          return id;
        });
        const reporter = { ...recordingProgress().reporter, start: () => order.push('strategies') };

        // Act
        await mergeRun(withProgress(ctx, reporter), { rev: 'feature', author });

        // Assert
        expect(order).toEqual(['snapshot', 'strategies']);
      });

      it('Then the merge author and committer sign both snapshot commits', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const spy = spyOnSnapshot();

        // Act
        await mergeRun(ctx, { rev: 'feature', author, committer });

        // Assert
        const wip = await readObject(ctx, (await snapshotOf(spy)) as ObjectId);
        if (wip.type !== 'commit') throw new Error('not a commit');
        const index = await readObject(ctx, wip.data.parents[1] as ObjectId);
        if (index.type !== 'commit') throw new Error('not a commit');
        expect([wip.data.author, wip.data.committer]).toEqual([author, committer]);
        expect([index.data.author, index.data.committer]).toEqual([author, committer]);
      });
    });
  });

  describe('Given a local edit and no identity anywhere', () => {
    describe('When merge runs', () => {
      it('Then git stash signs both snapshot commits instead of the merge refusing for want of an identity', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const spy = spyOnSnapshot();

        // Act
        await mergeRun(ctx, { rev: 'feature' }).catch(() => undefined);

        // Assert
        const wip = await readObject(ctx, (await snapshotOf(spy)) as ObjectId);
        if (wip.type !== 'commit') throw new Error('not a commit');
        const index = await readObject(ctx, wip.data.parents[1] as ObjectId);
        if (index.type !== 'commit') throw new Error('not a commit');
        const stash = { name: 'git stash', email: 'git@stash' };
        expect([wip.data.author, wip.data.committer]).toEqual([
          expect.objectContaining(stash),
          expect.objectContaining(stash),
        ]);
        expect(index.data.author).toEqual(expect.objectContaining(stash));
      });

      it('Then the fallback identity is stamped in whole seconds', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        const spy = spyOnSnapshot();
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_123_999);

        // Act
        await mergeRun(ctx, { rev: 'feature' }).catch(() => undefined);

        // Assert
        const wip = await readObject(ctx, (await snapshotOf(spy)) as ObjectId);
        if (wip.type !== 'commit') throw new Error('not a commit');
        expect(wip.data.author).toEqual(
          expect.objectContaining({ timestamp: 1_700_000_123, timezoneOffset: '+0000' }),
        );
      });
    });
  });

  describe('Given a local edit and an octopus merge', () => {
    describe('When merge runs', () => {
      it('Then the snapshot is taken', async () => {
        // Arrange
        const ctx = await divergedWithEdit();
        await checkout(ctx, { rev: 'feature' });
        await branchCreate(ctx, { name: 'other' });
        await checkout(ctx, { rev: 'other' });
        await commitPath(ctx, 'e.txt', 'e\n', 'on-other');
        await checkout(ctx, { rev: 'main' });
        await put(ctx, 'a.txt', 'edited\n');
        const spy = spyOnSnapshot();

        // Act
        await mergeRun(ctx, { rev: ['feature', 'other'], author });

        // Assert
        expect(await snapshotOf(spy)).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });
});

describe('merge — a staged change fails each strategy after the snapshot', () => {
  const put = (ctx: Context, path: string, content: string) =>
    ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

  const commitPath = async (ctx: Context, path: string, content: string, message: string) => {
    await put(ctx, path, content);
    await add(ctx, [path]);
    await commit(ctx, { message, author });
  };

  /** main, t and t2 diverge from a shared base; `dirty` is then staged on main. */
  const divergedWithStaged = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await commitPath(ctx, 'dirty', 'base\n', 'base');
    for (const name of ['t', 't2']) {
      await branchCreate(ctx, { name });
      await checkout(ctx, { rev: name });
      await commitPath(ctx, `${name}-file`, `${name}\n`, `on-${name}`);
      await checkout(ctx, { rev: 'main' });
    }
    await commitPath(ctx, 'o-file', 'o\n', 'on-main');
    await put(ctx, 'dirty', 'STAGED\n');
    await add(ctx, ['dirty']);
    return ctx;
  };

  const failureOf = async (ctx: Context, input: Partial<Parameters<typeof mergeRun>[1]>) => {
    const caught = await mergeRun(ctx, { rev: 't', author, ...input } as Parameters<
      typeof mergeRun
    >[1]).catch((error: unknown) => error);
    return (caught as TsgitError).data;
  };

  const spyOnSnapshot = () => vi.spyOn(stashMod, 'snapshotLocalChanges');

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a staged change and a lone ort strategy', () => {
    describe('When merge runs', () => {
      it('Then the snapshot is taken and the merge refuses the staged path', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, {});

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['dirty'],
          untracked: [],
        });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await readIndex(ctx).then((i) => i.entries.some((e) => e.path === 'dirty'))).toBe(
          true,
        );
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/dirty`)).toBe('STAGED\n');
      });
    });

    describe('When merge squashes', () => {
      it('Then the snapshot is taken and the merge refuses the staged path', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, { squash: true });

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['dirty'],
          untracked: [],
        });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a staged change and the ours strategy', () => {
    describe('When merge runs', () => {
      it('Then the strategy fails after the snapshot', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, { strategy: 'ours' });

        // Assert
        expect(data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'ours' });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a staged change and two heads', () => {
    describe('When merge runs', () => {
      it('Then the octopus strategy fails after the snapshot', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, { rev: ['t', 't2'] });

        // Assert
        expect(data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'octopus' });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a staged change and resolve under --no-commit', () => {
    describe('When merge runs', () => {
      it('Then the strategy fails after the snapshot', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, { strategy: 'resolve', commit: false });

        // Assert
        expect(data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'resolve' });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a staged change and several strategies', () => {
    describe('When merge runs', () => {
      it('Then no strategy handled the merge', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, { strategy: ['ort', 'ours'] });

        // Assert
        expect(data).toEqual({
          code: 'NO_MERGE_STRATEGY_HANDLED',
          strategies: ['ort', 'ours'],
        });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a staged change and the trivial branch', () => {
    describe('When merge commits with resolve', () => {
      it('Then it refuses the staged path before any snapshot', async () => {
        // Arrange
        const ctx = await divergedWithStaged();
        const spy = spyOnSnapshot();

        // Act
        const data = await failureOf(ctx, { strategy: 'resolve' });

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['dirty'],
          untracked: [],
        });
        expect(spy).not.toHaveBeenCalled();
      });
    });
  });
});

describe('merge — rewind and restore between strategies', () => {
  const put = (ctx: Context, path: string, content: string) =>
    ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

  const readWork = (ctx: Context, path: string) => ctx.fs.readUtf8(`${ctx.layout.workDir}/${path}`);

  const commitPath = async (ctx: Context, path: string, content: string, message: string) => {
    await put(ctx, path, content);
    await add(ctx, [path]);
    await commit(ctx, { message, author });
  };

  const NINE_LINES = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';

  /**
   * `main` and `t` diverge; `t` rewrites `f`, and `keep` when `conflicting`. A `twoSided` pair
   * edits `two` on both sides, so no in-index merge settles it.
   */
  const diverged = async ({ conflicting = false, twoSided = false } = {}): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await commitPath(ctx, 'f', 'v1\n', 'base-f');
    await commitPath(ctx, 'two', NINE_LINES, 'base-two');
    await commitPath(ctx, 'keep', 'k0\n', 'base-keep');
    await commitPath(ctx, 'dirty', 'base\n', 'base-dirty');
    await branchCreate(ctx, { name: 't' });
    await checkout(ctx, { rev: 't' });
    await commitPath(ctx, 'f', 'v2\n', 'on-t');
    if (twoSided) await commitPath(ctx, 'two', NINE_LINES.replace('1\n', 'T\n'), 'on-t-two');
    if (conflicting) await commitPath(ctx, 'keep', 'kT\n', 'on-t-keep');
    await checkout(ctx, { rev: 'main' });
    await commitPath(ctx, 'o-file', 'o\n', 'on-main');
    if (twoSided) await commitPath(ctx, 'two', NINE_LINES.replace('9\n', 'O\n'), 'on-main-two');
    if (conflicting) await commitPath(ctx, 'keep', 'kM\n', 'on-main-keep');
    return ctx;
  };

  /** A directory holding an untracked file stands where `f` is tracked, and `dirty` is edited. */
  const directoryOverTrackedF = async (ctx: Context): Promise<void> => {
    await ctx.fs.rm(`${ctx.layout.workDir}/f`);
    await put(ctx, 'f/u', 'untracked\n');
    await put(ctx, 'dirty', 'LOCAL\n');
  };

  const refusalOf = async (run: () => Promise<unknown>): Promise<TsgitError> => {
    try {
      await run();
    } catch (error) {
      return error as TsgitError;
    }
    throw new Error('expected a refusal');
  };

  const spyOnRewind = () => vi.spyOn(resetWorktreeMod, 'hardResetWorktreeToCommit');

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a directory over a tracked path and ort named twice', () => {
    describe('When merge runs', () => {
      it('Then the first ort refuses, the rewind removes the directory and the second merges', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        await directoryOverTrackedF(ctx);

        // Act
        const result = await mergeRun(ctx, { rev: 't', strategy: ['ort', 'ort'], author });

        // Assert
        expect(result.kind).toBe('merge');
        expect(await readWork(ctx, 'f')).toBe('v2\n');
        expect(await readWork(ctx, 'dirty')).toBe('LOCAL\n');
      });
    });
  });

  describe('Given a directory over a tracked path and a single ort', () => {
    describe('When merge is refused', () => {
      it('Then it names the path as a local change and restores the tree as it rewound it', async () => {
        // Arrange
        const ctx = await diverged();
        await directoryOverTrackedF(ctx);

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['f'],
          untracked: [],
        });
        expect(await readWork(ctx, 'f')).toBe('v1\n');
        expect(await readWork(ctx, 'dirty')).toBe('LOCAL\n');
      });
    });
  });

  describe('Given a single strategy that merges cleanly', () => {
    describe('When merge runs', () => {
      it('Then nothing is rewound', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const rewind = spyOnRewind();

        // Act
        await mergeRun(ctx, { rev: 't', author });

        // Assert
        expect(rewind).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a first strategy that fails and a second that merges', () => {
    describe('When merge runs', () => {
      it('Then the tree is rewound to HEAD once, before the second', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const rewind = spyOnRewind();

        // Act
        await mergeRun(ctx, { rev: 't', strategy: ['octopus', 'ort'], author });

        // Assert
        expect(rewind.mock.calls.map(([, target]) => target)).toEqual([head]);
      });
    });
  });

  describe('Given the best conflicting strategy is the last one tried', () => {
    describe('When merge runs', () => {
      it('Then only the rewind before it happens', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        const rewind = spyOnRewind();

        // Act
        const result = await mergeRun(ctx, { rev: 't', strategy: ['octopus', 'ort'], author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(rewind).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given the best conflicting strategy was not the last one tried', () => {
    describe('When merge runs', () => {
      it('Then the tree is rewound again before the conflict is written', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        const rewind = spyOnRewind();

        // Act
        const result = await mergeRun(ctx, { rev: 't', strategy: ['ort', 'octopus'], author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(rewind).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('Given the only strategy is not handled', () => {
    describe('When merge runs with octopus', () => {
      it('Then it is rewound and fails with that strategy', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const rewind = spyOnRewind();

        // Act
        const refusal = await refusalOf(() =>
          mergeRun(ctx, { rev: 't', strategy: 'octopus', author }),
        );

        // Assert
        expect(refusal.data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'octopus' });
        expect(rewind).toHaveBeenCalledTimes(1);
      });
    });

    describe('When merge runs with resolve and a strategy option', () => {
      it('Then it fails with resolve, not as a dirty tree', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        await directoryOverTrackedF(ctx);

        // Act
        const refusal = await refusalOf(() =>
          mergeRun(ctx, { rev: 't', strategy: 'resolve', strategyOptions: ['theirs'], author }),
        );

        // Assert
        expect(refusal.data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'resolve' });
      });
    });
  });

  describe('Given several strategies and none handles the merge', () => {
    describe('When merge runs', () => {
      it('Then it is rewound and fails naming every strategy', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const rewind = spyOnRewind();

        // Act
        const refusal = await refusalOf(() =>
          mergeRun(ctx, { rev: 't', strategy: ['octopus', 'octopus'], author }),
        );

        // Assert
        expect(refusal.data).toEqual({
          code: 'NO_MERGE_STRATEGY_HANDLED',
          strategies: ['octopus', 'octopus'],
        });
        expect(rewind).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('Given a conflicting merge whose clean path is blocked by a directory', () => {
    describe('When merge is refused', () => {
      it('Then it names the path as a local change and restores the tree', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        await directoryOverTrackedF(ctx);

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['f'],
          untracked: [],
        });
        expect(await readWork(ctx, 'f')).toBe('v1\n');
      });
    });
  });

  describe.each([
    ['--no-commit', { commit: false }],
    ['--squash', { squash: true }],
  ])('Given %s over a directory at a tracked path', (_label, extra) => {
    describe('When merge is refused', () => {
      it('Then it names the path as a local change and restores the tree', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        await directoryOverTrackedF(ctx);

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author, ...extra }));

        // Assert
        expect(refusal.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['f'],
          untracked: [],
        });
        expect(await readWork(ctx, 'f')).toBe('v1\n');
        expect(await readWork(ctx, 'dirty')).toBe('LOCAL\n');
      });
    });
  });

  describe('Given an ignored file where the merge adds a path beneath it and conflicts elsewhere', () => {
    describe('When merge runs', () => {
      it('Then the conflict is written and the ignored file gives way to the directory', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitPath(ctx, 'keep', 'k0\n', 'base');
        await branchCreate(ctx, { name: 't' });
        await checkout(ctx, { rev: 't' });
        await commitPath(ctx, 'keep', 'kT\n', 'on-t-keep');
        await commitPath(ctx, 'd/x', 'v2\n', 'on-t-add');
        await checkout(ctx, { rev: 'main' });
        await commitPath(ctx, 'keep', 'kM\n', 'on-main-keep');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, 'd\n');
        await put(ctx, 'd', 'ignored\n');

        // Act
        const result = await mergeRun(ctx, { rev: 't', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await readWork(ctx, 'd/x')).toBe('v2\n');
      });
    });
  });

  describe('Given a fast-forward over a directory at a tracked path', () => {
    describe('When merge is refused', () => {
      it('Then nothing is rewound and the directory stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitPath(ctx, 'f', 'v1\n', 'base');
        await branchCreate(ctx, { name: 't' });
        await checkout(ctx, { rev: 't' });
        await commitPath(ctx, 'f', 'v2\n', 'on-t');
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await put(ctx, 'f/u', 'untracked\n');
        const rewind = spyOnRewind();

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['f'],
          untracked: [],
        });
        expect(rewind).not.toHaveBeenCalled();
        expect(await readWork(ctx, 'f/u')).toBe('untracked\n');
      });
    });
  });

  const dropBlob = async (ctx: Context, content: string): Promise<ObjectId> => {
    const id = await writeBlob(ctx, content);
    await ctx.fs.rm(looseObjectPath(ctx.layout.gitDir, id));
    return id;
  };

  const autoMergeExists = (ctx: Context) => ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`);

  // A rewind writes the files again, so the entries' stat data may move on; what they record may not.
  const recordedEntries = async (ctx: Context) =>
    (await readIndex(ctx)).entries.map(({ path, id, mode, flags }) => ({ path, id, mode, flags }));

  describe('Given theirs changes a file whose new blob is missing', () => {
    describe('When a clean merge runs', () => {
      it('Then it rejects with that blob, the tree and index are as before and no AUTO_MERGE is left', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const missing = await dropBlob(ctx, 'v2\n');
        const indexBefore = await recordedEntries(ctx);

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.data).toMatchObject({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect(await readWork(ctx, 'f')).toBe('v1\n');
        expect(await recordedEntries(ctx)).toEqual(indexBefore);
        expect(await autoMergeExists(ctx)).toBe(false);
      });
    });
  });

  describe('Given a clean merge refused for an untracked directory', () => {
    describe('When merge runs', () => {
      it('Then no AUTO_MERGE is left', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await put(ctx, 'f/u', 'untracked\n');

        // Act
        await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(await autoMergeExists(ctx)).toBe(false);
      });
    });
  });

  describe.each([
    ['fast-forward', {}],
    ['squashed fast-forward', { squash: true }],
  ])('Given a %s whose new blob is missing', (_label, options) => {
    describe('When merge runs', () => {
      it('Then it rejects with that blob and HEAD stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitPath(ctx, 'f', 'v1\n', 'base');
        await branchCreate(ctx, { name: 't' });
        await checkout(ctx, { rev: 't' });
        await commitPath(ctx, 'f', 'v2\n', 'on-t');
        await checkout(ctx, { rev: 'main' });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const missing = await dropBlob(ctx, 'v2\n');

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author, ...options }));

        // Assert
        expect(refusal.data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
      });
    });
  });

  describe('Given an AUTO_MERGE an earlier pick left and a merge whose write fails', () => {
    describe('When merge runs', () => {
      it('Then AUTO_MERGE keeps the value it had', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const earlier = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${earlier}\n`);
        await dropBlob(ctx, 'v2\n');

        // Act
        await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(`${earlier}\n`);
      });
    });
  });

  /** `keep` conflicts by content, and `dirty` by modify/delete: theirs keeps it, its blob is missing. */
  const conflictingBesideMissingBlob = async (): Promise<{ ctx: Context; missing: ObjectId }> => {
    const ctx = await diverged({ conflicting: true });
    await checkout(ctx, { rev: 't' });
    await commitPath(ctx, 'dirty', 'kept-by-theirs\n', 'on-t-dirty');
    await checkout(ctx, { rev: 'main' });
    await rm(ctx, ['dirty']);
    await commit(ctx, { message: 'delete-dirty', author });
    return { ctx, missing: await dropBlob(ctx, 'kept-by-theirs\n') };
  };

  describe('Given a conflict whose kept blob of theirs is missing, beside another conflict', () => {
    describe('When merge runs', () => {
      it('Then it rejects with that blob and leaves the tree, the index and the refs as before', async () => {
        // Arrange
        const { ctx, missing } = await conflictingBesideMissingBlob();
        const indexBefore = await recordedEntries(ctx);

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.data).toMatchObject({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect(await readWork(ctx, 'keep')).toBe('kM\n');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/dirty`)).toBe(false);
        expect(await recordedEntries(ctx)).toEqual(indexBefore);
        expect(await autoMergeExists(ctx)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given local edits and a deletion beside a conflict that fails to write', () => {
    describe('When merge runs', () => {
      it('Then both are as the user left them after the rewind', async () => {
        // Arrange
        const { ctx } = await conflictingBesideMissingBlob();
        await put(ctx, 'o-file', 'edited\n');
        await ctx.fs.rm(`${ctx.layout.workDir}/two`);

        // Act
        await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(await readWork(ctx, 'o-file')).toBe('edited\n');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/two`)).toBe(false);
      });
    });
  });

  describe('Given two strategies and a write that fails', () => {
    describe('When merge runs', () => {
      it('Then it fails with no strategy handled', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        await dropBlob(ctx, 'v2\n');

        // Act
        const refusal = await refusalOf(() =>
          mergeRun(ctx, { rev: 't', strategy: ['ort', 'ort'], author }),
        );

        // Assert
        expect(refusal.data).toMatchObject({ code: 'NO_MERGE_STRATEGY_HANDLED' });
      });
    });
  });

  describe('Given the signal is aborted as a write fails', () => {
    describe('When merge runs', () => {
      it('Then it rethrows the failure and leaves the half-written tree and AUTO_MERGE', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        const missing = await dropBlob(ctx, 'v2\n');
        const controller = new AbortController();
        const lost = looseObjectPath(ctx.layout.gitDir, missing);
        const read = ctx.fs.read.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'read').mockImplementation((path, ...rest) => {
          if (path === lost) controller.abort();
          return read(path, ...rest);
        });

        // Act
        const refusal = await refusalOf(() =>
          mergeRun({ ...ctx, signal: controller.signal }, { rev: 't', author }),
        );

        // Assert
        expect(refusal.data).toEqual({ code: 'OPERATION_ABORTED' });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/f`)).toBe(false);
        expect(await autoMergeExists(ctx)).toBe(true);
      });
    });
  });

  const stagedAt = async (ctx: Context, path: string) =>
    (await readIndex(ctx)).entries
      .filter((entry) => entry.path === path)
      .map((entry) => entry.flags.stage);

  const MARKED_KEEP = '<<<<<<< HEAD\nkM\n=======\nkT\n>>>>>>> t\n';

  describe('Given a conflict and a message of any shape', () => {
    describe('When merge runs', () => {
      it.each(['', ' \n', 'm  ', 'm\n\n\n', '\n  lead\n\n\n# c'])(
        'Then it stops and MERGE_MSG holds the message %j as given, then the hint',
        async (message) => {
          // Arrange
          const ctx = await diverged({ conflicting: true });

          // Act
          const result = await mergeRun(ctx, { rev: 't', author, message });

          // Assert
          expect(result.kind).toBe('conflict');
          expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
            `${message}\n\n# Conflicts:\n#\tkeep\n`,
          );
          expect(await stagedAt(ctx, 'keep')).toEqual([1, 2, 3]);
        },
      );
    });
  });

  describe('Given a conflict and a directory where a state file goes', () => {
    describe.each([
      { name: 'MERGE_MSG', squash: false, mergeHead: true },
      { name: 'MERGE_MODE', squash: false, mergeHead: true },
      { name: 'MERGE_MSG', squash: true, mergeHead: false },
      { name: 'SQUASH_MSG', squash: true, mergeHead: false },
    ])('When merge writes $name, squashing $squash', ({ name, squash, mergeHead }) => {
      it('Then it rejects and keeps the conflicted index, the markers and AUTO_MERGE', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        const blocked = `${ctx.layout.gitDir}/${name}`;
        await ctx.fs.mkdir(blocked);

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author, squash }));

        // Assert
        expect(refusal.data).toMatchObject({ path: expect.stringContaining(name) });
        expect(await stagedAt(ctx, 'keep')).toEqual([1, 2, 3]);
        expect(await readWork(ctx, 'keep')).toBe(MARKED_KEEP);
        expect(await readWork(ctx, 'f')).toBe('v2\n');
        expect(await autoMergeExists(ctx)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(mergeHead);
      });
    });
  });

  describe('Given a conflict whose index cannot be written', () => {
    describe('When merge runs', () => {
      it('Then it rejects with that error, rewinds nothing and records no merge', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        const rename = ctx.fs.rename.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'rename').mockImplementation(async (from, to) => {
          const isStop = to === `${ctx.layout.gitDir}/index` && (await autoMergeExists(ctx));
          if (isStop) throw new Error('index write failed');
          return rename(from, to);
        });

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.message).toBe('index write failed');
        expect(await readWork(ctx, 'keep')).toBe(MARKED_KEEP);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a write that fails and an AUTO_MERGE that cannot be put back', () => {
    const lockAutoMergeAsItReads = (ctx: Context, missing: ObjectId): void => {
      const lost = looseObjectPath(ctx.layout.gitDir, missing);
      const read = ctx.fs.read.bind(ctx.fs);
      vi.spyOn(ctx.fs, 'read').mockImplementation(async (path, ...rest) => {
        if (path === lost) await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE.lock`, '');
        return read(path, ...rest);
      });
    };

    const conflicting = conflictingBesideMissingBlob;
    const clean = async () => {
      const ctx = await diverged({ twoSided: true });
      return { ctx, missing: await dropBlob(ctx, 'v2\n') };
    };

    describe.each([
      { label: 'conflicting', build: conflicting, file: 'keep', content: 'kM\n' },
      { label: 'clean', build: clean, file: 'f', content: 'v1\n' },
    ])('When a $label merge runs', ({ build, file, content }) => {
      it('Then it rejects with the failed write, rewinds and reports the ref', async () => {
        // Arrange
        const { ctx, missing } = await build();
        lockAutoMergeAsItReads(ctx, missing);
        const warned: string[] = [];
        const logging = { ...ctx, logger: { warn: (line: string) => warned.push(line) } };

        // Act
        const refusal = await refusalOf(() => mergeRun(logging, { rev: 't', author }));

        // Assert
        expect(refusal.data).toMatchObject({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect(await readWork(ctx, file)).toBe(content);
        expect(await stagedAt(ctx, file)).toEqual([0]);
        expect(warned).toEqual([expect.stringMatching(/^unable to put AUTO_MERGE back: ./)]);
      });
    });
  });

  type HidingFlag = 'skipWorktree' | 'assumeValid';

  const hide = async (ctx: Context, path: string, flag: HidingFlag): Promise<void> => {
    const { entries } = await readIndex(ctx);
    const lock = await acquireIndexLock(ctx);
    await lock.commit(
      entries.map((entry) =>
        entry.path === path ? { ...entry, flags: { ...entry.flags, [flag]: true } } : entry,
      ),
      'replace',
    );
  };

  describe.each([
    { strategy: 'ort', flag: 'skipWorktree', path: 'dirty', kept: true },
    { strategy: 'ort', flag: 'skipWorktree', path: 'f', kept: true },
    { strategy: 'ort', flag: 'skipWorktree', path: 'two', kept: true },
    { strategy: 'ort', flag: 'assumeValid', path: 'dirty', kept: true },
    { strategy: 'ort', flag: 'assumeValid', path: 'f', kept: false },
    { strategy: 'ort', flag: 'assumeValid', path: 'two', kept: false },
    { strategy: 'resolve', flag: 'skipWorktree', path: 'dirty', kept: true },
    { strategy: 'resolve', flag: 'skipWorktree', path: 'f', kept: true },
    { strategy: 'resolve', flag: 'skipWorktree', path: 'two', kept: false },
    { strategy: 'resolve', flag: 'assumeValid', path: 'dirty', kept: true },
    { strategy: 'resolve', flag: 'assumeValid', path: 'f', kept: false },
    { strategy: 'resolve', flag: 'assumeValid', path: 'two', kept: false },
  ] as const)(
    'Given $path with $flag set by hand, a conflict elsewhere and the $strategy strategy',
    ({ strategy, flag, path, kept }) => {
      describe('When merge runs', () => {
        it(`Then the entry ${kept ? 'keeps' : 'loses'} the flag and no other gains it`, async () => {
          // Arrange
          const ctx = await diverged({ conflicting: true, twoSided: true });
          await hide(ctx, path, flag);

          // Act
          const result = await mergeRun(ctx, { rev: 't', strategy, author });

          // Assert
          const { entries } = await readIndex(ctx);
          const flagged = entries.filter(({ flags }) => flags.skipWorktree || flags.assumeValid);
          expect(result.kind).toBe('conflict');
          expect(flagged.map((entry) => [entry.path, entry.flags])).toEqual(
            kept ? [[path, { ...STAGE0_FLAGS, [flag]: true }]] : [],
          );
        });
      });
    },
  );

  describe.each([
    { label: 'sparse patterns and a flag set by hand', hidden: true, matcher: () => true },
    { label: 'no sparse patterns and no flag', hidden: false, matcher: undefined },
  ])('Given $label', ({ hidden, matcher }) => {
    describe('When the flags of a conflict stop are settled', () => {
      it('Then the entries come back as they are', async () => {
        // Arrange
        const ctx = await diverged();
        const { entries } = await readIndex(ctx);
        if (hidden) await hide(ctx, 'dirty', 'skipWorktree');
        const sut = withHandSetFlags;

        // Act
        const result = await sut(ctx, entries, matcher);

        // Assert
        expect(result).toEqual(entries);
      });
    });
  });

  describe('Given sparse patterns and a file assumed unchanged', () => {
    describe('When the flags of a conflict stop are settled', () => {
      it.each([
        { patterns: 'mark skip-worktree', skipWorktree: true },
        { patterns: 'leave visible', skipWorktree: false },
      ])('Then an entry the patterns $patterns stays assumed unchanged', async (row) => {
        // Arrange
        const ctx = await diverged();
        const { entries } = await readIndex(ctx);
        await hide(ctx, 'dirty', 'assumeValid');
        const flags = { ...STAGE0_FLAGS, skipWorktree: row.skipWorktree };
        const built = entries.map((entry) =>
          entry.path === 'dirty' ? { ...entry, flags } : entry,
        );
        const sut = withHandSetFlags;

        // Act
        const result = await sut(ctx, built, () => true);

        // Assert
        expect(result).toEqual(
          built.map((entry) =>
            entry.path === 'dirty' ? { ...entry, flags: { ...flags, assumeValid: true } } : entry,
          ),
        );
      });
    });
  });

  describe('Given a file assumed unchanged that the merge makes executable', () => {
    describe('When the flags of a conflict stop are settled', () => {
      it('Then its entry is no longer assumed unchanged', async () => {
        // Arrange
        const ctx = await diverged();
        const { entries } = await readIndex(ctx);
        await hide(ctx, 'dirty', 'assumeValid');
        const built = entries.map((entry) =>
          entry.path === 'dirty' ? { ...entry, mode: FILE_MODE.EXECUTABLE } : entry,
        );
        const sut = withHandSetFlags;

        // Act
        const result = await sut(ctx, built, undefined);

        // Assert
        expect(result).toEqual(built);
      });
    });
  });

  describe('Given the conflicted path hidden by hand', () => {
    describe('When merge runs', () => {
      it('Then its stages carry no flag', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        await hide(ctx, 'keep', 'skipWorktree');

        // Act
        await mergeRun(ctx, { rev: 't', author });

        // Assert
        const { entries } = await readIndex(ctx);
        expect(await stagedAt(ctx, 'keep')).toEqual([1, 2, 3]);
        expect(entries.filter(({ flags }) => flags.skipWorktree)).toEqual([]);
      });
    });
  });

  describe('Given an octopus whose first head content-merges a path hidden by hand', () => {
    describe('When its last head conflicts', () => {
      it('Then the content-merged entry loses the flag and the untouched one keeps it', async () => {
        // Arrange
        const ctx = await diverged({ conflicting: true });
        await checkout(ctx, { rev: 'main' });
        await branchCreate(ctx, { name: 'first', startPoint: 't~2' });
        await checkout(ctx, { rev: 'first' });
        await commitPath(ctx, 'two', NINE_LINES.replace('1\n', 'T\n'), 'on-first-two');
        await checkout(ctx, { rev: 'main' });
        await commitPath(ctx, 'two', NINE_LINES.replace('9\n', 'O\n'), 'on-main-two');
        await hide(ctx, 'two', 'skipWorktree');
        await hide(ctx, 'dirty', 'skipWorktree');

        // Act
        const result = await mergeRun(ctx, { rev: ['first', 't'], author });

        // Assert
        const { entries } = await readIndex(ctx);
        expect(result.kind).toBe('conflict');
        expect(
          entries.filter(({ flags }) => flags.skipWorktree).map((entry) => entry.path),
        ).toEqual(['dirty']);
      });
    });
  });

  describe('Given a clean merge whose commit fails after the checkout', () => {
    describe('When merge runs', () => {
      it('Then the merged file and AUTO_MERGE stay', async () => {
        // Arrange
        const ctx = await diverged({ twoSided: true });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main.lock`, '');

        // Act
        const refusal = await refusalOf(() => mergeRun(ctx, { rev: 't', author }));

        // Assert
        expect(refusal.data).toEqual({ code: 'REF_LOCKED', name: 'refs/heads/main' });
        expect(await autoMergeExists(ctx)).toBe(true);
        expect(await readWork(ctx, 'f')).toBe('v2\n');
      });
    });
  });
});

describe('merge — a conflicted file whose result is our own entry', () => {
  type Kind = 'plain' | 'exec' | 'link' | 'submodule';
  type Files = Readonly<Record<string, readonly [Kind, string]>>;
  const MODES: Record<Kind, FileMode> = {
    plain: FILE_MODE.REGULAR,
    exec: FILE_MODE.EXECUTABLE,
    link: FILE_MODE.SYMLINK,
    submodule: FILE_MODE.GITLINK,
  };

  const commitFiles = async (
    ctx: Context,
    branch: string,
    files: Files,
    parents: ReadonlyArray<ObjectId>,
  ): Promise<ObjectId> => {
    const leaves = await Promise.all(
      Object.entries(files).map(async ([path, [kind, content]]) => ({
        path: path as FilePath,
        id: await writeBlob(ctx, content),
        mode: MODES[kind],
      })),
    );
    const id = await createCommit(ctx, {
      tree: await writeNestedTree(ctx, leaves),
      parents: [...parents],
      author,
      committer: author,
      message: branch,
      extraHeaders: [],
    });
    await seedRef(ctx, `refs/heads/${branch}` as RefName, id, { reflogMessage: 'seed' });
    return id;
  };

  /** `main` is checked out with its files on disk and staged; `theirs` forks from the same base. */
  const diverging = async (base: Files, ours: Files, theirs: Files): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    const root = await commitFiles(ctx, 'base', base, []);
    await commitFiles(ctx, 'main', ours, [root]);
    await commitFiles(ctx, 'theirs', theirs, [root]);
    for (const [path, [kind, content]] of Object.entries(ours)) {
      const target = `${ctx.layout.workDir}/${path}`;
      if (kind === 'link') await ctx.fs.symlink(content, target);
      else await ctx.fs.writeUtf8(target, content);
      await add(ctx, [path]);
    }
    return ctx;
  };

  const forget = async (ctx: Context, content: string): Promise<void> => {
    const id = await writeBlob(ctx, content);
    await ctx.fs.rm(looseObjectPath(ctx.layout.gitDir, id));
  };

  const stagesAt = async (ctx: Context, path: string): Promise<ReadonlyArray<number>> =>
    (await readIndex(ctx)).entries
      .filter((entry) => entry.path === path && entry.flags.stage > 0)
      .map((entry) => entry.flags.stage);

  const SHAPES = [
    {
      title: 'an add/add mode clash',
      base: {} as Files,
      ours: { f: ['plain', 'A'] } as Files,
      theirs: { f: ['exec', 'A'] } as Files,
      stages: [2, 3],
    },
    {
      title: 'a modify/delete that keeps our file',
      base: { f: ['plain', 'A'] } as Files,
      ours: { f: ['plain', 'B'] } as Files,
      theirs: {} as Files,
      stages: [1, 2],
    },
    {
      title: 'a distinct-types conflict that keeps our link',
      base: {} as Files,
      ours: { f: ['link', 'to-ours'] } as Files,
      theirs: { f: ['plain', 'theirs\n'] } as Files,
      stages: [2],
    },
  ];

  describe.each(SHAPES)('Given $title', ({ base, ours, theirs, stages }) => {
    const [[kind, content]] = Object.values(ours) as [readonly [Kind, string]];

    describe('When our blob is missing from the store', () => {
      it('Then the merge conflicts and leaves our file as it is', async () => {
        // Arrange
        const ctx = await diverging(base, ours, theirs);
        await forget(ctx, content);

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stagesAt(ctx, 'f')).toEqual(expect.arrayContaining(stages));
        const onDisk =
          kind === 'link'
            ? await ctx.fs.readlink(`${ctx.layout.workDir}/f`)
            : await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`);
        expect(onDisk).toBe(content);
      });
    });

    describe('When the file was deleted from the work tree', () => {
      it('Then the merge conflicts and the file stays absent', async () => {
        // Arrange
        const ctx = await diverging(base, ours, theirs);
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await lstatIfPresent(ctx.fs, `${ctx.layout.workDir}/f`)).toBeUndefined();
      });
    });
  });

  describe.each(SHAPES)('Given $title', ({ base, ours, theirs }) => {
    const [[kind]] = Object.values(ours) as [readonly [Kind, string]];

    describe('When the file was edited in the work tree', () => {
      it('Then the merge conflicts and the edit stays on disk', async () => {
        // Arrange
        const ctx = await diverging(base, ours, theirs);
        const target = `${ctx.layout.workDir}/f`;
        await ctx.fs.rm(target);
        if (kind === 'link') await ctx.fs.symlink('edited-target', target);
        else await ctx.fs.writeUtf8(target, 'edited locally');

        // Act
        const result = await mergeRun(ctx, {
          rev: 'theirs',
          author,
          allowUnrelatedHistories: true,
        });

        // Assert
        expect(result.kind).toBe('conflict');
        const onDisk =
          kind === 'link' ? await ctx.fs.readlink(target) : await ctx.fs.readUtf8(target);
        expect(onDisk).toBe(kind === 'link' ? 'edited-target' : 'edited locally');
      });
    });
  });

  describe('Given a held file with a staged change', () => {
    describe('When merge runs', () => {
      it('Then it refuses with the file listed as a local change', async () => {
        // Arrange
        const ctx = await diverging({}, { f: ['plain', 'A'] }, { f: ['exec', 'A'] });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'staged');
        await add(ctx, ['f']);
        const sut = mergeRun;

        // Act
        const attempt = sut(ctx, { rev: 'theirs', author, allowUnrelatedHistories: true });

        // Assert
        await expect(attempt).rejects.toMatchObject({
          data: { code: 'WORKING_TREE_DIRTY', localChanges: ['f'] },
        });
      });
    });
  });

  describe('Given a held file beside a path theirs changes and a path theirs deletes', () => {
    describe('When merge runs', () => {
      it('Then the changed path is written and the deleted one removed', async () => {
        // Arrange
        const ctx = await diverging(
          { g: ['plain', 'g0\n'], h: ['plain', 'h0\n'] },
          { f: ['plain', 'A'], g: ['plain', 'g0\n'], h: ['plain', 'h0\n'] },
          { f: ['exec', 'A'], g: ['plain', 'g1\n'] },
        );

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/g`)).toBe('g1\n');
        expect(await lstatIfPresent(ctx.fs, `${ctx.layout.workDir}/h`)).toBeUndefined();
      });
    });
  });

  describe('Given a held file deleted from disk whose last sibling theirs deletes', () => {
    describe('When merge runs', () => {
      it('Then the emptied directory is pruned', async () => {
        // Arrange
        const ctx = await diverging(
          { 'd/s': ['plain', 's\n'] },
          { 'd/f': ['plain', 'A'], 'd/s': ['plain', 's\n'] },
          { 'd/f': ['exec', 'A'] },
        );
        await ctx.fs.rm(`${ctx.layout.workDir}/d/f`);

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await lstatIfPresent(ctx.fs, `${ctx.layout.workDir}/d`)).toBeUndefined();
      });
    });
  });

  describe('Given a held .gitattributes deleted from disk and a path theirs changes', () => {
    describe('When merge runs', () => {
      it('Then the path is converted by the attributes the merge keeps', async () => {
        // Arrange
        const attributes = '* text eol=crlf\n';
        const ctx = await diverging(
          { 'n.txt': ['plain', 'a\n'] },
          { '.gitattributes': ['plain', attributes], 'n.txt': ['plain', 'a\n'] },
          { '.gitattributes': ['exec', attributes], 'n.txt': ['plain', 'b\n'] },
        );
        await ctx.fs.rm(`${ctx.layout.workDir}/.gitattributes`);

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/n.txt`)).toBe('b\r\n');
      });
    });
  });

  describe('Given a directory rename that carries our file onto their directory', () => {
    describe('When merge runs with an untracked file in that directory', () => {
      it('Then the untracked file is left alone and our file moves aside', async () => {
        // Arrange
        const [a, b] = ['1\n2\n3\n4\n', 'a\nb\nc\nd\n'];
        const ctx = await diverging(
          { 'old/a': ['plain', a], 'old/b': ['plain', b] },
          { 'old/a': ['plain', a], 'old/b': ['plain', b], 'old/f': ['plain', 'ours\n'] },
          { 'new/a': ['plain', a], 'new/b': ['plain', b], 'new/f/x': ['plain', 'theirs\n'] },
        );
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/new/f/untracked`, 'precious\n');

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/new/f/untracked`)).toBe('precious\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/new/f/x`)).toBe('theirs\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/new/f~HEAD`)).toBe('ours\n');
      });
    });
  });

  describe('Given a directory rename that carries our link onto their submodule', () => {
    describe('When merge runs with an untracked file at that path', () => {
      it('Then the untracked file is left alone and our link moves aside', async () => {
        // Arrange
        const [a, b] = ['1\n2\n3\n4\n', 'a\nb\nc\nd\n'];
        const ctx = await diverging(
          { 'old/a': ['plain', a], 'old/b': ['plain', b] },
          { 'old/a': ['plain', a], 'old/b': ['plain', b], 'old/f': ['link', 'to-ours'] },
          { 'new/a': ['plain', a], 'new/b': ['plain', b], 'new/f': ['submodule', 'tip'] },
        );
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/new/f`, 'precious\n');

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/new/f`)).toBe('precious\n');
        expect(await ctx.fs.readlink(`${ctx.layout.workDir}/new/f~HEAD`)).toBe('to-ours');
      });
    });
  });

  describe('Given our file replaced by a directory of untracked files where theirs adds a directory', () => {
    describe('When merge runs', () => {
      it('Then it refuses with the path as untracked', async () => {
        // Arrange
        const ctx = await diverging(
          {},
          { f: ['plain', 'ours\n'] },
          { 'f/x': ['plain', 'theirs\n'] },
        );
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/mine`, 'mine\n');
        const sut = mergeRun;

        // Act
        const refusal = await sut(ctx, { rev: 'theirs', author }).catch((error) => error);

        // Assert
        expect(refusal.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: [],
          untracked: ['f'],
        });
      });
    });
  });

  describe('Given a held file beside an ordinary conflict', () => {
    describe('When merge runs', () => {
      it('Then the ordinary conflict is written with markers', async () => {
        // Arrange
        const ctx = await diverging(
          { c: ['plain', 'base\n'] },
          { f: ['plain', 'A'], c: ['plain', 'ours\n'] },
          { f: ['exec', 'A'], c: ['plain', 'theirs\n'] },
        );
        await forget(ctx, 'A');

        // Act
        const result = await mergeRun(ctx, { rev: 'theirs', author });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/c`)).toContain('<<<<<<<');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('A');
      });
    });
  });
});

describe('merge start refresh', () => {
  const START = 1_700_000_000_000;
  const LATER_MS = 10_000;
  const COMMIT_ID = /^[0-9a-f]{40}$/;

  afterEach(() => {
    vi.useRealTimers();
  });

  const write = (ctx: Context, name: string, text: string): Promise<void> =>
    ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, text);

  /** `main` holds f and g; `feature` is one commit ahead with h, so a merge of it fast-forwards. */
  const settledRepo = async (): Promise<Context> => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const ctx = createMemoryContext();
    await init(ctx);
    await write(ctx, 'f', 'v1\n');
    await write(ctx, 'g', 'g1\n');
    await add(ctx, ['f', 'g']);
    await commit(ctx, { message: 'base', author, committer: author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await write(ctx, 'h', 'h\n');
    await add(ctx, ['h']);
    await commit(ctx, { message: 'ahead', author, committer: author });
    await checkout(ctx, { rev: 'main' });
    return ctx;
  };

  /** Rewrites f with the same bytes ten seconds on: only its stat data drifts. */
  const driftF = async (ctx: Context): Promise<void> => {
    vi.setSystemTime(START + LATER_MS);
    await write(ctx, 'f', 'v1\n');
  };

  const mtimeOfF = async (ctx: Context): Promise<number> => {
    invalidateIndexCache(ctx);
    const found = (await readIndex(ctx)).entries.find((entry) => entry.path === 'f');
    if (found === undefined) throw new Error('f is not tracked');
    return found.mtimeSeconds;
  };

  const workDirOf = (ctx: Context): string => {
    const { workDir } = ctx.layout;
    if (workDir === undefined) throw new Error('the repository has no work tree');
    return workDir;
  };

  const IDENTITIES = { author, committer: author };

  const treesOf = async (ctx: Context) => ({
    target: await commitTreeOf(ctx, await resolveRef(ctx, 'refs/heads/feature' as RefName)),
    head: await commitTreeOf(ctx, await resolveRef(ctx, 'HEAD' as RefName)),
  });

  const writeTreeOf = async (ctx: Context, basis?: 'as-written' | 'refreshed') => {
    const { target, head } = await treesOf(ctx);
    const sut = attemptNonConflictTree;
    const result = await sut(ctx, target, head, 'leave', basis);
    if (result.kind !== 'written') throw new Error('the write was refused');
    return result.entries;
  };

  const mtimeIn = (entries: ReadonlyArray<IndexEntry>): number => {
    const found = entries.find((entry) => entry.path === 'f');
    if (found === undefined) throw new Error('f is not written');
    return found.mtimeSeconds;
  };

  describe('Given f drifted and a target tree that adds h', () => {
    describe('When the non-conflict tree is written with basis refreshed', () => {
      it('Then the returned f entry carries its new stat', async () => {
        // Arrange
        const ctx = await settledRepo();
        await driftF(ctx);

        // Act
        const result = await writeTreeOf(ctx, 'refreshed');

        // Assert
        expect(mtimeIn(result)).toBe((START + LATER_MS) / 1000);
      });
    });

    describe('When the non-conflict tree is written with the default basis', () => {
      it('Then the returned f entry keeps the stat as read', async () => {
        // Arrange
        const ctx = await settledRepo();
        await driftF(ctx);

        // Act
        const result = await writeTreeOf(ctx);

        // Assert
        expect(mtimeIn(result)).toBe(START / 1000);
      });
    });
  });

  describe('Given f drifted and an ancestor target', () => {
    describe('When merge fast-forwards', () => {
      it('Then the index on disk carries the new stat of f', async () => {
        // Arrange
        const ctx = await settledRepo();
        await driftF(ctx);

        // Act
        const sut = mergeRun;
        const result = await sut(ctx, { rev: 'feature', author });

        // Assert
        expect(result.kind).toBe('fast-forward');
        expect(await mtimeOfF(ctx)).toBe((START + LATER_MS) / 1000);
      });
    });

    describe('When the fast-forward is refused over an untracked file in the way', () => {
      it('Then the index on disk keeps the drifted stat of f', async () => {
        // Arrange
        const ctx = await settledRepo();
        await driftF(ctx);
        await write(ctx, 'h', 'untracked\n');

        // Act
        const sut = mergeRun;
        const result = sut(ctx, { rev: 'feature', author });

        // Assert
        await expect(result).rejects.toMatchObject({
          data: { code: 'WORKING_TREE_DIRTY', untracked: ['h'] },
        });
        expect(await mtimeOfF(ctx)).toBe(START / 1000);
      });
    });
  });

  describe('Given f drifted and g modified', () => {
    describe('When the snapshot is taken', () => {
      it('Then it returns a stash id and the index on disk carries the new stat of f', async () => {
        // Arrange
        const ctx = await settledRepo();
        await driftF(ctx);
        await write(ctx, 'g', 'edited\n');

        // Act
        const sut = stashMod.snapshotLocalChanges;
        const result = await sut(ctx, workDirOf(ctx), IDENTITIES);

        // Assert
        expect(result).toMatch(COMMIT_ID);
        expect(await mtimeOfF(ctx)).toBe((START + LATER_MS) / 1000);
      });
    });
  });

  describe('Given only f drifted', () => {
    describe('When the snapshot is taken', () => {
      it('Then it returns undefined and the index on disk carries the new stat of f', async () => {
        // Arrange
        const ctx = await settledRepo();
        await driftF(ctx);

        // Act
        const sut = stashMod.snapshotLocalChanges;
        const result = await sut(ctx, workDirOf(ctx), IDENTITIES);

        // Assert
        expect(result).toBeUndefined();
        expect(await mtimeOfF(ctx)).toBe((START + LATER_MS) / 1000);
      });
    });
  });

  describe('Given nothing drifted and nothing racy', () => {
    describe('When the snapshot is taken', () => {
      it('Then it returns undefined and the index bytes are unchanged', async () => {
        // Arrange
        const ctx = await settledRepo();
        vi.setSystemTime(START + LATER_MS);
        const indexPath = `${ctx.layout.gitDir}/index`;
        const before = await ctx.fs.read(indexPath);

        // Act
        const sut = stashMod.snapshotLocalChanges;
        const result = await sut(ctx, workDirOf(ctx), IDENTITIES);

        // Assert
        expect(result).toBeUndefined();
        expect(await ctx.fs.read(indexPath)).toEqual(before);
      });
    });
  });
});

describe('merge conflict stop stat data', () => {
  const START = 1_700_000_000_000;
  const LATER_MS = 10_000;
  const MERGE_SECONDS = (START + LATER_MS) / 1000;

  type Files = Readonly<Record<string, string>>;

  const BASE: Files = {
    keep: 'k\n',
    c: 'c\n',
    m: '1\n2\n3\n4\n5\n',
    t: 't\n',
    s: 's\n',
    gone: 'g\n',
  };
  const THEIRS: Files = { c: 'theirs\n', m: '1\n2\n3\n4\n5u\n', t: 't2\n', n: 'n\n' };
  const OURS: Files = { c: 'ours\n', m: '1o\n2\n3\n4\n5\n' };

  afterEach(() => {
    vi.useRealTimers();
  });

  const commitFiles = async (ctx: Context, files: Files, message: string): Promise<void> => {
    for (const [name, text] of Object.entries(files)) {
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, text);
    }
    await add(ctx, Object.keys(files));
    await commit(ctx, { message, author, committer: author });
  };

  const seed = async (heads: ReadonlyArray<readonly [string, Files]>): Promise<Context> => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const ctx = createMemoryContext();
    await init(ctx);
    await commitFiles(ctx, BASE, 'base');
    for (const [name, files] of heads) {
      await branchCreate(ctx, { name });
      await checkout(ctx, { rev: name });
      await commitFiles(ctx, files, name);
      await checkout(ctx, { rev: 'main' });
    }
    return ctx;
  };

  const seedMerge = async (): Promise<Context> => {
    const ctx = await seed([['u', THEIRS]]);
    await commitFiles(ctx, OURS, 'ours');
    return ctx;
  };

  const flag = async (
    ctx: Context,
    path: string,
    flags: { readonly skipWorktree: boolean },
  ): Promise<void> => {
    const { entries } = await readIndex(ctx);
    const lock = await acquireIndexLock(ctx);
    await lock.commit(
      entries.map((entry) =>
        entry.path === path ? { ...entry, flags: { ...entry.flags, ...flags } } : entry,
      ),
      'replace',
    );
    invalidateIndexCache(ctx);
  };

  const stageZero = async (ctx: Context, path: string): Promise<IndexEntry> => {
    invalidateIndexCache(ctx);
    const found = (await readIndex(ctx)).entries.find(
      (entry) => entry.path === path && entry.flags.stage === 0,
    );
    if (found === undefined) throw new Error(`${path} has no stage-0 entry`);
    return found;
  };

  const stopOn = async (ctx: Context, rev: string | ReadonlyArray<string>): Promise<void> => {
    vi.setSystemTime(START + LATER_MS);
    const result = await mergeRun(ctx, { rev, author, committer: author });
    expect(result.kind).toBe('conflict');
  };

  const statOf = async (ctx: Context, path: string) => {
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${path}`);
    return {
      mtimeSeconds: Math.floor(stat.mtimeMs / 1000),
      fileSize: stat.size,
      ino: stat.ino,
    };
  };

  describe('Given an untouched keep with a refreshed entry and a conflict on c', () => {
    describe('When merge.run stops', () => {
      it('Then keep keeps its prior stat fields', async () => {
        // Arrange
        const ctx = await seedMerge();
        const prior = await stageZero(ctx, 'keep');

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const result = await stageZero(ctx, 'keep');
        expect(prior.mtimeSeconds).toBe(START / 1000);
        expect(result).toEqual(prior);
      });
    });
  });

  describe('Given theirs adds n and changes t', () => {
    describe('When merge.run stops', () => {
      it.each(['n', 't'])('Then %s carries the lstat of the file written', async (path) => {
        // Arrange
        const ctx = await seedMerge();

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const result = await stageZero(ctx, path);
        expect(result).toMatchObject(await statOf(ctx, path));
        expect(result.mtimeSeconds).toBe(MERGE_SECONDS);
      });
    });
  });

  describe('Given a clean content merge of m', () => {
    describe('When merge.run stops', () => {
      it('Then m carries the stat of the merged file', async () => {
        // Arrange
        const ctx = await seedMerge();

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const result = await stageZero(ctx, 'm');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/m`)).toBe('1o\n2\n3\n4\n5u\n');
        expect(result).toMatchObject(await statOf(ctx, 'm'));
        expect(result.mtimeSeconds).toBe(MERGE_SECONDS);
      });
    });
  });

  describe('Given s flagged and present, sparse off', () => {
    describe('When merge.run stops', () => {
      it('Then s keeps its prior stat and skipWorktree', async () => {
        // Arrange
        const ctx = await seedMerge();
        await flag(ctx, 's', { skipWorktree: true });
        const prior = await stageZero(ctx, 's');

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const result = await stageZero(ctx, 's');
        expect(prior.flags.skipWorktree).toBe(true);
        expect(result).toEqual(prior);
      });
    });
  });

  describe('Given gone deleted from the work tree and untouched', () => {
    describe('When merge.run stops', () => {
      it('Then its prior stat stays', async () => {
        // Arrange
        const ctx = await seedMerge();
        await ctx.fs.rm(`${ctx.layout.workDir}/gone`);
        const prior = await stageZero(ctx, 'gone');

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const result = await stageZero(ctx, 'gone');
        expect(prior.mtimeSeconds).toBe(START / 1000);
        expect(result).toEqual(prior);
      });
    });
  });

  describe('Given the conflicted c', () => {
    describe('When merge.run stops', () => {
      it('Then its stages keep zero stat', async () => {
        // Arrange
        const ctx = await seedMerge();

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const stages = (await readIndex(ctx)).entries.filter(
          (entry) => entry.path === 'c' && entry.flags.stage !== 0,
        );
        expect(stages.map((entry) => entry.flags.stage)).toEqual([1, 2, 3]);
        expect(stages.map((entry) => entry.mtimeSeconds)).toEqual([0, 0, 0]);
        expect(stages.map((entry) => entry.fileSize)).toEqual([0, 0, 0]);
      });
    });
  });

  describe('Given cone sparse, s/x outside with its bit cleared by hand', () => {
    describe('When merge.run stops', () => {
      it('Then s/x has skipWorktree and its prior stat', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(START);
        const ctx = createMemoryContext();
        await init(ctx);
        await commitFiles(ctx, { keep: 'k\n', c: 'c\n', 's/x': 'x\n', 'd/y': 'y\n' }, 'base');
        await branchCreate(ctx, { name: 'u' });
        await checkout(ctx, { rev: 'u' });
        await commitFiles(ctx, { c: 'theirs\n', n: 'n\n' }, 'u');
        await checkout(ctx, { rev: 'main' });
        await commitFiles(ctx, { c: 'ours\n' }, 'ours');
        await sparseCheckoutSet(ctx, { patterns: ['d'], cone: true });
        await flag(ctx, 's/x', { skipWorktree: false });
        const prior = await stageZero(ctx, 's/x');

        // Act
        const sut = stopOn;
        await sut(ctx, 'u');

        // Assert
        const result = await stageZero(ctx, 's/x');
        expect(prior.flags.skipWorktree).toBe(false);
        expect(result).toEqual({ ...prior, flags: { ...prior.flags, skipWorktree: true } });
      });
    });
  });

  describe('Given an octopus stop over an untouched a and paths the heads add', () => {
    describe('When merge.run stops', () => {
      it('Then a keeps its prior stat and b1, b2 carry their files', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(START);
        const ctx = createMemoryContext();
        await init(ctx);
        await commitFiles(ctx, { a: 'a\n', m: 'm\n' }, 'base');
        for (const [name, files] of [
          ['b1', { b1: 'b1\n' }],
          ['b2', { b2: 'b2\n' }],
          ['c1', { m: 'c1\n' }],
        ] as const) {
          await branchCreate(ctx, { name });
          await checkout(ctx, { rev: name });
          await commitFiles(ctx, files, name);
          await checkout(ctx, { rev: 'main' });
        }
        await commitFiles(ctx, { m: 'm2\n' }, 'ours');
        const prior = await stageZero(ctx, 'a');

        // Act
        const sut = stopOn;
        await sut(ctx, ['b1', 'b2', 'c1']);

        // Assert
        expect(await stageZero(ctx, 'a')).toEqual(prior);
        for (const path of ['b1', 'b2']) {
          const result = await stageZero(ctx, path);
          expect(result).toMatchObject(await statOf(ctx, path));
          expect(result.mtimeSeconds).toBe(MERGE_SECONDS);
        }
      });
    });
  });

  describe("Given a conflicted merge with autostash over a staged, flagged p the autostash's reset wrote back", () => {
    describe('When commit runs', () => {
      it('Then the autostash is applied and no stash entry is left', async () => {
        // Arrange
        const ctx = await seed([['u', { c: 'theirs\n' }]]);
        await commitFiles(ctx, { c: 'ours\n' }, 'ours');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s`, 'y\n');
        await add(ctx, ['s']);
        await flag(ctx, 's', { skipWorktree: true });
        await ctx.fs.rm(`${ctx.layout.workDir}/s`);
        vi.setSystemTime(START + LATER_MS);
        await mergeRun(ctx, { rev: 'u', autostash: true, author, committer: author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c`, 'resolved\n');
        await add(ctx, ['c']);

        // Act
        const sut = commit;
        await sut(ctx, { message: 'merged', author, committer: author });

        // Assert
        expect(await readReflog(ctx, 'refs/stash' as RefName)).toEqual([]);
      });
    });
  });

  describe('Given a built entry flagged differently from its prior entry', () => {
    describe('When withConflictStopStatData runs', () => {
      it('Then the result keeps the built flags and the prior stat', async () => {
        // Arrange
        const ctx = await seedMerge();
        const prior = await stageZero(ctx, 'keep');
        const built: IndexEntry = {
          ...prior,
          mtimeSeconds: 0,
          fileSize: 0,
          ino: 0,
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        const sut = withConflictStopStatData;

        // Act
        const result = await sut(ctx, [built], await readIndex(ctx), new Set());

        // Assert
        expect(result).toEqual([{ ...prior, flags: built.flags }]);
      });
    });
  });

  describe('Given a write, a deletion, a path the matcher excludes and a path holding escaped bytes', () => {
    describe('When writeConflictingWorkingTree runs', () => {
      it('Then the returned set holds the write only', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await writeBlob(ctx, 'x\n');
        const known = (path: string): MergeOutcome => ({
          status: 'resolved-known',
          path: path as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        });
        const outcomes: ReadonlyArray<MergeOutcome> = [
          known('w'),
          { status: 'resolved-deleted', path: 'gone' as FilePath },
          known('drop.txt'),
          known('e\uDCFF'),
        ];
        const changed = new Set(['w', 'gone', 'drop.txt', 'e\uDCFF'] as FilePath[]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/gone`, 'g\n');
        const sut = writeConflictingWorkingTree;

        // Act
        const result = await sut(ctx, outcomes, [], changed, (p) => !p.startsWith('drop'));

        // Assert
        expect(result).toEqual(new Set(['w']));
      });
    });
  });
});
