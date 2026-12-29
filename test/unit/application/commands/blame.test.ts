import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import {
  type BlameResult,
  blame,
  type CommittedBlameLine,
} from '../../../../src/application/commands/blame.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import * as historyRewriteMod from '../../../../src/application/commands/internal/history-rewrite.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { mv } from '../../../../src/application/commands/mv.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { findTreeEntry } from '../../../../src/application/primitives/internal/resolve-tree-path.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import * as readObjectMod from '../../../../src/application/primitives/read-object.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import * as lineDiffMod from '../../../../src/domain/diff/line-diff.js';
import * as xdlClassifyMod from '../../../../src/domain/diff/xdiff/xdl-classify.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { AuthorIdentity, Blob, ObjectId, Tree } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  refuseReadOnSymlink,
  serializeIndexFixtureAsync,
  writeRawObjectBytes,
} from '../primitives/fixtures.js';
import { asBareContext } from './fixtures.js';
import { trackRaw } from './raw-name-before-removal-fixtures.js';

const ident = (name: string, timestamp: number): AuthorIdentity => ({
  name,
  email: `${name}@example.com`,
  timestamp,
  timezoneOffset: '+0000',
});

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Narrow a committed-rev result to its committed lines, asserting none is uncommitted. */
const committedLines = (result: BlameResult): readonly CommittedBlameLine[] =>
  result.lines.map((line) => {
    if (!line.committed) throw new Error('expected a committed line');
    return line;
  });

let clock = 1_700_000_000;

const commitFile = async (
  ctx: Context,
  name: string,
  path: string,
  content: string,
): Promise<ObjectId> => {
  clock += 60;
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);
  await add(ctx, [path]);
  const result = await commit(ctx, {
    message: `${name} subject\n\nbody`,
    author: ident(name, clock),
    committer: ident(name, clock),
  });
  return result.id;
};

const seed = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  return ctx;
};

describe('Given a linear history that modifies one line and appends another', () => {
  describe('When blaming the file', () => {
    it('Then each line is attributed to the commit that last touched it', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'line1\nline2\nline3\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2-mod\nline3\nline4\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c2, c1, c2]);
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2, 3, 4]);
      expect(result.lines.map((l) => text(l.content))).toEqual([
        'line1\n',
        'line2-mod\n',
        'line3\n',
        'line4\n',
      ]);
    });

    it('Then root-commit lines are boundaries and later-commit lines carry previous', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'line1\nline2\nline3\n');
      await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2-mod\nline3\nline4\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result)[0]!.boundary).toBe(true);
      expect(result.lines[0]!.previous).toBeUndefined();
      expect(committedLines(result)[1]!.boundary).toBe(false);
      expect(result.lines[1]!.previous).toEqual({ commit: c1, path: 'f.txt' });
    });
  });
});

describe('Given a shallow boundary hand-written mid-chain over a modified file', () => {
  describe('When blaming the file', () => {
    it('Then the boundary commit is a boundary and its real parent is never read', async () => {
      // Arrange — c1 introduces line1; c2 appends line2. Without grafting, line1
      // would blame to c1 (unmodified, passed through). Marking c2 shallow must
      // stop the walk there instead, attributing every surviving line to c2.
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'line1\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2\n');
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${c2}\n`);

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c2, c2]);
      expect(committedLines(result).every((l) => l.boundary)).toBe(true);
      expect(result.lines.every((l) => l.previous === undefined)).toBe(true);
    });
  });
});

describe('Given a commit that prepends lines above existing content', () => {
  describe('When blaming the file', () => {
    it('Then surviving lines keep their source line but gain a new final line', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'orig1\norig2\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'new1\nnew2\norig1\norig2\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c2, c2, c1, c1]);
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2, 3, 4]);
      expect(result.lines.map((l) => l.sourceLine)).toEqual([1, 2, 1, 2]);
    });
  });
});

describe('Given a single root commit', () => {
  describe('When blaming the file', () => {
    it('Then the line is a boundary carrying the commit subject', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'only\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(result.lines).toHaveLength(1);
      expect(committedLines(result)[0]!.commit).toBe(c1);
      expect(committedLines(result)[0]!.boundary).toBe(true);
      expect(committedLines(result)[0]!.summary).toBe('c1 subject');
      expect(result.lines[0]!.sourcePath).toBe('f.txt');
    });
  });
});

describe('Given an empty file', () => {
  describe('When blaming it', () => {
    it('Then no lines are reported', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'empty.txt', '');

      // Act
      const result = await blame(ctx, 'empty.txt');

      // Assert
      expect(result.lines).toEqual([]);
      expect(result.path).toBe('empty.txt');
    });
  });

  describe('When blaming it with a line range', () => {
    it('Then it refuses with INVALID_OPTION file has only 0 lines', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'empty.txt', '');

      // Act + Assert
      await expect(blame(ctx, 'empty.txt', { range: { start: 1, end: 1 } })).rejects.toMatchObject({
        data: { code: 'INVALID_OPTION', option: '-L', reason: 'file has only 0 lines' },
      });
    });
  });
});

describe('Given a path that cannot resolve to a blob in the tree', () => {
  describe('When blaming it', () => {
    it.each([
      {
        label: 'a path absent from the revision',
        path: 'missing.txt',
        arrange: async (ctx: Context): Promise<{ rev?: ObjectId }> => {
          await commitFile(ctx, 'c1', 'f.txt', 'a\n');
          return {};
        },
      },
      {
        label: 'a path that names a directory',
        path: 'dir',
        arrange: async (ctx: Context): Promise<{ rev?: ObjectId }> => {
          await commitFile(ctx, 'c1', 'dir/a.txt', 'x\n');
          await commitFile(ctx, 'c2', 'dir/b.txt', 'y\n');
          return {};
        },
      },
      {
        label: 'a path that names a gitlink submodule entry',
        path: 'mysub',
        arrange: async (ctx: Context): Promise<{ rev?: ObjectId }> => {
          const base = await commitFile(ctx, 'c1', 'keep.txt', 'x\n');
          const treeId = await writeObject(ctx, {
            type: 'tree',
            id: '' as ObjectId,
            entries: [treeEntry(FILE_MODE.GITLINK, 'mysub', base)],
          } as Tree);
          clock += 60;
          const rev = await createCommit(ctx, {
            tree: treeId,
            parents: [base],
            author: ident('c2', clock),
            committer: ident('c2', clock),
            message: 'add submodule',
          });
          return { rev };
        },
      },
    ])('Then it refuses with PATH_NOT_IN_TREE ($label)', async ({ path, arrange }) => {
      // Arrange
      const ctx = await seed();
      const { rev } = await arrange(ctx);

      // Act + Assert
      try {
        await blame(ctx, path, rev !== undefined ? { rev } : undefined);
        expect.unreachable('blame should refuse the path');
      } catch (error) {
        expect(error).toBeInstanceOf(TsgitError);
        expect((error as TsgitError).data).toMatchObject({
          code: 'PATH_NOT_IN_TREE',
          path,
        });
      }
    });
  });
});

describe('Given an explicit older revision', () => {
  describe('When blaming the file as of that revision', () => {
    it('Then only that revision content is blamed', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'line1\nline2\n');
      await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2-mod\n');

      // Act
      const result = await blame(ctx, 'f.txt', { rev: c1 });

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c1]);
      expect(result.lines.map((l) => text(l.content))).toEqual(['line1\n', 'line2\n']);
    });
  });
});

describe('Given a clean merge of two branches that changed different lines', () => {
  describe('When blaming the merge tip', () => {
    it('Then each line is blamed to the branch that changed it, never the merge', async () => {
      // Arrange — side changes line 1, main changes line 3, line 2 untouched
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\n');
      await branchCreate(ctx, { name: 'side' });
      await checkout(ctx, { rev: 'side' });
      const side = await commitFile(ctx, 'side', 'f.txt', 'a-side\nb\nc\n');
      await checkout(ctx, { rev: 'main' });
      const main = await commitFile(ctx, 'main', 'f.txt', 'a\nb\nc-main\n');
      clock += 60;
      const merged = await mergeRun(ctx, {
        rev: 'side',
        author: ident('merger', clock),
        committer: ident('merger', clock),
      });

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(merged.kind).toBe('merge');
      expect(committedLines(result).map((l) => l.commit)).toEqual([side, c1, main]);
      expect(result.lines.map((l) => text(l.content))).toEqual(['a-side\n', 'b\n', 'c-main\n']);
      expect(committedLines(result)[1]!.boundary).toBe(true);
      const mergeId = merged.kind === 'merge' ? merged.id : undefined;
      expect(committedLines(result).some((l) => l.commit === mergeId)).toBe(false);
    });
  });
});

describe('Given a file first added by a non-root commit', () => {
  describe('When blaming it', () => {
    it('Then its lines blame the adding commit, with no boundary and no previous', async () => {
      // Arrange — c1 touches another file; c2 introduces f.txt fresh (no rename)
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'other.txt', 'unrelated\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'fresh1\nfresh2\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c2, c2]);
      expect(committedLines(result).every((l) => l.boundary)).toBe(false);
      expect(result.lines.every((l) => l.previous === undefined)).toBe(true);
    });
  });
});

describe('Given a file renamed wholesale by a later commit', () => {
  describe('When blaming the file under its new name', () => {
    it('Then lines are followed across the rename to their originating commits', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'line1\nline2\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2-mod\n');
      await mv(ctx, ['f.txt'], 'renamed.txt');
      clock += 60;
      const c3 = (
        await commit(ctx, {
          message: 'c3 rename',
          author: ident('c3', clock),
          committer: ident('c3', clock),
        })
      ).id;

      // Act
      const result = await blame(ctx, 'renamed.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c2]);
      expect(result.lines.map((l) => l.sourcePath)).toEqual(['f.txt', 'f.txt']);
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2]);
      expect(committedLines(result).some((l) => l.commit === c3)).toBe(false);
      expect(result.lines[1]!.previous).toEqual({ commit: c1, path: 'f.txt' });
    });
  });
});

describe('Given a commit that rewrites every line of the file', () => {
  describe('When blaming the file', () => {
    it('Then all lines are blamed to the rewrite, none to the original', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'x\ny\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c2, c2]);
      expect(committedLines(result).some((l) => l.commit === c1)).toBe(false);
    });
  });
});

describe('Given a commit whose parent has a differing blob at the same path', () => {
  describe('When blaming the file', () => {
    it('Then the differing line is blamed at the child, not passed to the parent', async () => {
      // Arrange — c2's f.txt differs from c1's at the parent-entry oid, so the
      // suspect must diff against the parent rather than skip straight through.
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'a\nB\nc\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c2, c1]);
    });
  });
});

describe('Given a commit whose parent has the identical blob at the same path', () => {
  describe('When blaming the file', () => {
    it('Then every line passes through to the ancestor unchanged', async () => {
      // Arrange — c2 touches an unrelated file, leaving f.txt's tree entry
      // identical (same oid) to c1's — every line must pass straight to c1.
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\n');
      await commitFile(ctx, 'c2', 'other.txt', 'unrelated\n');

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c1, c1]);
      expect(committedLines(result).every((l) => l.boundary)).toBe(true);
    });
  });
});

/**
 * `readObject`/`readRawObject` reads for `id` across both spies — counts
 * logical read/parse attempts regardless of which entry point made them, so
 * the assertion survives the loose-object byte cache underneath (a second
 * `ctx.fs.read` for the same oid can be served from cache, but a second call
 * into either primitive still shows up here).
 */
const objectReadsOf = (
  id: ObjectId,
  readObjectSpy: ReturnType<typeof vi.spyOn>,
  readRawObjectSpy: ReturnType<typeof vi.spyOn>,
): number =>
  [...readObjectSpy.mock.calls, ...readRawObjectSpy.mock.calls].filter(
    ([, calledId]) => calledId === id,
  ).length;

describe("Given a parent whose root tree equals the child's", () => {
  describe('When the parent is resolved', () => {
    it('Then no tree object is read for it', async () => {
      // Arrange — c2 reuses c1's tree verbatim (a message-only child commit),
      // so the per-level oid short-circuit sees the root match with zero reads.
      const ctx = await seed();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'a\nb\n');
      await add(ctx, ['f.txt']);
      clock += 60;
      const c1 = await commit(ctx, {
        message: 'c1 subject',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      clock += 60;
      const c2 = await createCommit(ctx, {
        tree: c1.tree,
        parents: [c1.id],
        author: ident('c2', clock),
        committer: ident('c2', clock),
        message: 'c2 message-only change',
      });
      const readObjectSpy = vi.spyOn(readObjectMod, 'readObject');
      const readRawObjectSpy = vi.spyOn(readObjectMod, 'readRawObject');

      // Act
      await blame(ctx, 'f.txt', { rev: c2 });

      // Assert — the shared tree is read once in total, resolving c2's own
      // path; c1's resolution (the parent) reads it zero additional times.
      expect(objectReadsOf(c1.tree, readObjectSpy, readRawObjectSpy)).toBe(1);
      readObjectSpy.mockRestore();
      readRawObjectSpy.mockRestore();
    });
  });
});

describe("Given a parent that differs from the child only outside the blamed path's first segment", () => {
  describe('When the file is blamed', () => {
    it('Then the descent stops at the first equal level', async () => {
      // Arrange — a/b/c.txt is byte-identical in c1 and c2; only the sibling
      // a/other.txt changes, so the root and a/ differ but a/b/ does not.
      const ctx = await seed();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/b/c.txt`, 'x\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/other.txt`, 'A\n');
      await add(ctx, ['a/b/c.txt', 'a/other.txt']);
      clock += 60;
      await commit(ctx, {
        message: 'c1',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/other.txt`, 'B\n');
      await add(ctx, ['a/other.txt']);
      clock += 60;
      const c2 = await commit(ctx, {
        message: 'c2',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      });
      const abEntry = await findTreeEntry(ctx, c2.tree, 'a/b');
      if (abEntry === undefined) throw new Error('test setup: a/b missing from c2');
      const readObjectSpy = vi.spyOn(readObjectMod, 'readObject');
      const readRawObjectSpy = vi.spyOn(readObjectMod, 'readRawObject');

      // Act
      await blame(ctx, 'a/b/c.txt', { rev: c2.id });

      // Assert — a/b/ is read once in total, resolving c2's own path; c1's
      // resolution matches a/b/'s oid at the second level and never reads
      // a/b/'s own content again to look for c.txt inside it.
      expect(objectReadsOf(abEntry.id, readObjectSpy, readRawObjectSpy)).toBe(1);
      readObjectSpy.mockRestore();
      readRawObjectSpy.mockRestore();
    });
  });
});

describe('Given a grandparent that shares a subtree with the parent but the child does not', () => {
  describe('When the file is blamed across three generations', () => {
    it("Then the grandparent's resolution reuses the parent's own accurate chain, matching one level higher than the child's chain would", async () => {
      // Arrange — a/b/c.txt never changes across c0→c1→c2. a/ itself is
      // byte-identical between c0 and c1 (only z.txt differs there), but
      // DIFFERS between c1 and c2 (a/other.txt changes at c2). The suspect
      // scheduled at c1 (a TREESAME hop from c2, matching two levels down at
      // a/b/) must carry c1's OWN root/a-level oids, not c2's stale ones, or
      // resolving c0 (c1's parent) re-descends into a/ a second time to find
      // a match that was already available one level higher.
      const ctx = await seed();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/other.txt`, 'same\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/b/c.txt`, 'x\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'Z0\n');
      await add(ctx, ['a/other.txt', 'a/b/c.txt', 'z.txt']);
      clock += 60;
      await commit(ctx, {
        message: 'c0',
        author: ident('c0', clock),
        committer: ident('c0', clock),
      });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'Z1\n');
      await add(ctx, ['z.txt']);
      clock += 60;
      const c1 = await commit(ctx, {
        message: 'c1',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      const c1aEntry = await findTreeEntry(ctx, c1.tree, 'a');
      if (c1aEntry === undefined) throw new Error('test setup: a missing from c1');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/other.txt`, 'different\n');
      await add(ctx, ['a/other.txt']);
      clock += 60;
      const c2 = await commit(ctx, {
        message: 'c2',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      });
      const readObjectSpy = vi.spyOn(readObjectMod, 'readObject');
      const readRawObjectSpy = vi.spyOn(readObjectMod, 'readRawObject');

      // Act
      await blame(ctx, 'a/b/c.txt', { rev: c2.id });

      // Assert — a/'s shared oid (identical in c0 and c1) is read as an
      // object exactly once (resolving c1 against c2, where a/ genuinely
      // differs and a real descent into a/ is required); resolving c0
      // against c1's stored chain matches it at the entry level instead of
      // reading it again to descend a second time.
      expect(objectReadsOf(c1aEntry.id, readObjectSpy, readRawObjectSpy)).toBe(1);
      readObjectSpy.mockRestore();
      readRawObjectSpy.mockRestore();
    });
  });
});

describe('Given a suspect whose blob is unchanged across three generations', () => {
  describe('When the file is blamed', () => {
    it('Then the blob is split once', async () => {
      // Arrange — c1 introduces f.txt; c2, c3, c4 touch only other.txt, so
      // f.txt is TREESAME at every hop walking back from c4 to c1.
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      await commitFile(ctx, 'c2', 'other.txt', '1\n');
      await commitFile(ctx, 'c3', 'other.txt', '2\n');
      const c4 = await commitFile(ctx, 'c4', 'other.txt', '3\n');
      const splitLinesSpy = vi.spyOn(lineDiffMod, 'splitLines');

      // Act
      await blame(ctx, 'f.txt', { rev: c4 });

      // Assert
      expect(splitLinesSpy).toHaveBeenCalledTimes(1);
      splitLinesSpy.mockRestore();
    });
  });
});

describe('Given a two-commit history where the parent hop actually changes the file', () => {
  describe('When the file is blamed', () => {
    it('Then the changed-parent hop diffs via diffPresplitLines, passing the carried suspect.lines as theirsLines unchanged', async () => {
      // Arrange — c1 introduces f.txt, c2 modifies it: the c1 hop diffs c1's
      // freshly-split blob against c2's ALREADY-split suspect.lines, by
      // reference, rather than handing diffLines raw bytes to re-split.
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'a\nb-mod\n');
      const diffLinesSpy = vi.spyOn(lineDiffMod, 'diffLines');
      const diffPresplitLinesSpy = vi.spyOn(lineDiffMod, 'diffPresplitLines');

      // Act
      await blame(ctx, 'f.txt', { rev: c2 });

      // Assert
      expect(diffLinesSpy).not.toHaveBeenCalled();
      expect(diffPresplitLinesSpy).toHaveBeenCalledTimes(1);
      const [oursLines, theirsLines] = diffPresplitLinesSpy.mock.calls[0]!;
      expect(theirsLines).toEqual(lineDiffMod.splitLines(new TextEncoder().encode('a\nb-mod\n')));
      expect(oursLines).toEqual(lineDiffMod.splitLines(new TextEncoder().encode('a\nb\n')));
      diffLinesSpy.mockRestore();
      diffPresplitLinesSpy.mockRestore();
    });
  });
});

describe('Given a linear history where every hop actually changes the file', () => {
  describe('When the file is blamed across all four hops', () => {
    it('Then each distinct blob is hashed once, not once per hop it appears in', async () => {
      // Arrange — c1..c4 each append a line, so every hop diffs for real
      // instead of short-circuiting on TREESAME; c2 and c3's blobs are each
      // a parent-side blob at one hop and the very next hop's child-side
      // blob, the exact reuse window this cache targets.
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\nd\ne\n');
      await commitFile(ctx, 'c2', 'f.txt', 'a\nb\nc\nd\ne\nf\n');
      await commitFile(ctx, 'c3', 'f.txt', 'a\nb\nc\nd\ne\nf\ng\n');
      const c4 = await commitFile(ctx, 'c4', 'f.txt', 'a\nb\nc\nd\ne\nf\ng\nh\n');
      const hashLineSideSpy = vi.spyOn(xdlClassifyMod, 'hashLineSide');

      // Act
      await blame(ctx, 'f.txt', { rev: c4 });

      // Assert — one call per distinct blob (c1, c2, c3, c4): c2's and c3's
      // blobs are each hashed once despite serving as both a hop's parent
      // side and the next hop's child side.
      expect(hashLineSideSpy).toHaveBeenCalledTimes(4);
      hashLineSideSpy.mockRestore();
    });
  });
});

describe('Given a merge commit with two parents', () => {
  describe('When the merge tip is blamed', () => {
    it('Then each parent commit object is read once', async () => {
      // Arrange — side changes line 1, main changes line 3, line 2 untouched:
      // both parents receive passed entries and are later processed as
      // suspects in their own right.
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\n');
      await branchCreate(ctx, { name: 'side' });
      await checkout(ctx, { rev: 'side' });
      const side = await commitFile(ctx, 'side', 'f.txt', 'a-side\nb\nc\n');
      await checkout(ctx, { rev: 'main' });
      const main = await commitFile(ctx, 'main', 'f.txt', 'a\nb\nc-main\n');
      clock += 60;
      await mergeRun(ctx, {
        rev: 'side',
        author: ident('merger', clock),
        committer: ident('merger', clock),
      });
      const readCommitDataSpy = vi.spyOn(historyRewriteMod, 'readCommitData');

      // Act
      await blame(ctx, 'f.txt');

      // Assert — each parent's own commit object is read once (by whichever
      // resolution first discovers it), never re-read when it pops as a suspect.
      const readsOf = (id: ObjectId): number =>
        readCommitDataSpy.mock.calls.filter(([, calledId]) => calledId === id).length;
      expect(readsOf(side)).toBe(1);
      expect(readsOf(main)).toBe(1);
      readCommitDataSpy.mockRestore();
    });
  });
});

describe('Given a symlink at the blamed path', () => {
  describe('When the file is blamed across a commit that changes its target', () => {
    it('Then its target string is blamed as content', async () => {
      // Arrange
      const ctx = await seed();
      await ctx.fs.symlink('target-v1', `${ctx.layout.workDir}/link`);
      await add(ctx, ['link']);
      clock += 60;
      await commit(ctx, {
        message: 'c1',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      await ctx.fs.rm(`${ctx.layout.workDir}/link`);
      await ctx.fs.symlink('target-v2', `${ctx.layout.workDir}/link`);
      await add(ctx, ['link']);
      clock += 60;
      const c2 = await commit(ctx, {
        message: 'c2',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      });

      // Act
      const result = await blame(ctx, 'link');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c2.id]);
      expect(text(result.lines[0]!.content)).toBe('target-v2');
    });
  });
});

describe('Given a gitlink at the blamed path in an ancestor commit', () => {
  describe('When a descendant replaces it with a regular file of the same name', () => {
    it('Then the gitlink ancestor is treated as absent, not blamed through', async () => {
      // Arrange
      const ctx = await seed();
      const base = await commitFile(ctx, 'base', 'keep.txt', 'x\n');
      const gitlinkTreeId = await writeObject(ctx, {
        type: 'tree',
        id: '' as ObjectId,
        entries: [treeEntry(FILE_MODE.GITLINK, 'mysub', base)],
      } as Tree);
      clock += 60;
      const c1 = await createCommit(ctx, {
        tree: gitlinkTreeId,
        parents: [base],
        author: ident('c1', clock),
        committer: ident('c1', clock),
        message: 'c1 gitlink',
      });
      const blobId = await writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: new TextEncoder().encode('real content\n'),
      } as Blob);
      const regularTreeId = await writeObject(ctx, {
        type: 'tree',
        id: '' as ObjectId,
        entries: [treeEntry(FILE_MODE.REGULAR, 'mysub', blobId)],
      } as Tree);
      clock += 60;
      const c2 = await createCommit(ctx, {
        tree: regularTreeId,
        parents: [c1],
        author: ident('c2', clock),
        committer: ident('c2', clock),
        message: 'c2 replaces gitlink with a file',
      });

      // Act
      const result = await blame(ctx, 'mysub', { rev: c2 });

      // Assert — 'mysub' is treated as freshly introduced at c2, never
      // blamed through the gitlink ancestor.
      expect(committedLines(result).map((l) => l.commit)).toEqual([c2]);
      expect(committedLines(result)[0]!.boundary).toBe(false);
      expect(result.lines[0]!.previous).toBeUndefined();
    });
  });
});

describe('Given a commit whose `tree` field points at a non-tree object', () => {
  describe('When blaming a path as of that revision', () => {
    it('Then refuses with UNEXPECTED_OBJECT_TYPE rather than degrading to a path-not-found', async () => {
      // Arrange — the root of the descent shares the same raw byte-scan as
      // every other level (the path-descent loop's own consolidation); it
      // must still assert the root is actually a tree, the way `readTree`'s
      // own peel-chain does, instead of silently returning "not found" for
      // the whole file.
      const ctx = await seed();
      const blobId = await writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: new TextEncoder().encode('not a tree'),
      } as Blob);
      clock += 60;
      const corrupt = await createCommit(ctx, {
        tree: blobId,
        parents: [],
        author: ident('corrupt', clock),
        committer: ident('corrupt', clock),
        message: 'commit with a corrupt tree field',
      });

      // Act / Assert
      try {
        await blame(ctx, 'f.txt', { rev: corrupt });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TsgitError);
        const data = (error as TsgitError).data;
        expect(data.code).toBe('UNEXPECTED_OBJECT_TYPE');
        if (data.code === 'UNEXPECTED_OBJECT_TYPE') {
          expect(data.expected).toBe('tree');
          expect(data.actual).toBe('blob');
          expect(data.id).toBe(blobId);
        }
      }
    });
  });
});

describe('Given a blamed line living inside an otherwise-large blob', () => {
  describe('When the file is blamed', () => {
    it("Then a finalized line's content does not retain the whole inflated blob buffer", async () => {
      // Arrange — one real line, padded with many throwaway lines so the
      // blob is large; only the first line survives to be blamed.
      const ctx = await seed();
      const padding = Array.from({ length: 500 }, (_, i) => `pad${i}\n`).join('');
      await commitFile(ctx, 'c1', 'f.txt', `real\n${padding}`);

      // Act
      const result = await blame(ctx, 'f.txt');
      const content = result.lines[0]!.content;

      // Assert — a copy's own backing buffer is exactly its own length; a
      // subarray view into the original (much larger) blob would report the
      // blob's full byte length instead.
      expect(content.buffer.byteLength).toBe(content.byteLength);
    });
  });
});

describe('Given a rename of a file inside a subdirectory', () => {
  describe('When blaming it under the new nested name', () => {
    it('Then the rename is followed across the subtree to the originating commit', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'dir/a.txt', 'deep1\ndeep2\n');
      await mv(ctx, ['dir/a.txt'], 'dir/b.txt');
      clock += 60;
      const c2 = (
        await commit(ctx, {
          message: 'c2 nested rename',
          author: ident('c2', clock),
          committer: ident('c2', clock),
        })
      ).id;

      // Act
      const result = await blame(ctx, 'dir/b.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c1]);
      expect(result.lines.map((l) => l.sourcePath)).toEqual(['dir/a.txt', 'dir/a.txt']);
      expect(committedLines(result).some((l) => l.commit === c2)).toBe(false);
    });
  });
});

describe('Given a rename whose source path is unchanged across a further ancestor', () => {
  describe('When blaming past the rename to that ancestor', () => {
    it("Then the line still blames to the root commit — the rename hop's chain is usable for a further short-circuit", async () => {
      // Arrange — c0 introduces dir/a.txt and other.txt; c1 touches only
      // other.txt (dir/ untouched, so dir/'s oid is identical in c0 and c1);
      // c2 renames dir/a.txt to dir/b.txt with no content change. Blaming
      // dir/b.txt from c2 must follow the rename to dir/a.txt, then keep
      // walking past c1 (TREESAME on dir/) all the way to c0.
      const ctx = await seed();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dir/a.txt`, 'x\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/other.txt`, '0\n');
      await add(ctx, ['dir/a.txt', 'other.txt']);
      clock += 60;
      const c0 = (
        await commit(ctx, {
          message: 'c0',
          author: ident('c0', clock),
          committer: ident('c0', clock),
        })
      ).id;
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/other.txt`, '1\n');
      await add(ctx, ['other.txt']);
      clock += 60;
      await commit(ctx, {
        message: 'c1',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      await mv(ctx, ['dir/a.txt'], 'dir/b.txt');
      clock += 60;
      await commit(ctx, {
        message: 'c2',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      });

      // Act
      const result = await blame(ctx, 'dir/b.txt');

      // Assert
      expect(committedLines(result).map((l) => l.commit)).toEqual([c0]);
      expect(committedLines(result)[0]!.boundary).toBe(true);
      expect(result.lines[0]!.sourcePath).toBe('dir/a.txt');
    });
  });
});

describe('Given a commit that renames two files at once', () => {
  describe('When blaming each renamed file', () => {
    it('Then each follows to its own source, not the other rename', async () => {
      // Arrange
      const ctx = await seed();
      clock += 60;
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'aa\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'bb\n');
      await add(ctx, ['a.txt', 'b.txt']);
      const c1 = (
        await commit(ctx, {
          message: 'c1 two files',
          author: ident('c1', clock),
          committer: ident('c1', clock),
        })
      ).id;
      await mv(ctx, ['a.txt'], 'x.txt');
      await mv(ctx, ['b.txt'], 'y.txt');
      clock += 60;
      await commit(ctx, {
        message: 'c2 two renames',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      });

      // Act
      const blameX = await blame(ctx, 'x.txt');
      const blameY = await blame(ctx, 'y.txt');

      // Assert
      expect(committedLines(blameX).map((l) => l.commit)).toEqual([c1]);
      expect(blameX.lines[0]!.sourcePath).toBe('a.txt');
      expect(committedLines(blameY).map((l) => l.commit)).toEqual([c1]);
      expect(blameY.lines[0]!.sourcePath).toBe('b.txt');
    });
  });
});

describe('Given a deleted file whose content two added files each partially keep', () => {
  const buildFanOutEdit = async (): Promise<{ ctx: Context; c1: ObjectId; c2: ObjectId }> => {
    const ctx = await seed();
    const original = `${Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n')}\n`;
    const c1 = await commitFile(ctx, 'c1', 'a.txt', original);
    await rm(ctx, ['a.txt']);
    const bContent = `${[...Array.from({ length: 8 }, (_, i) => `l${i + 1}`), 'XX', 'YY'].join('\n')}\n`;
    const cContent = `${[...Array.from({ length: 9 }, (_, i) => `l${i + 1}`), 'ZZ'].join('\n')}\n`;
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, bContent);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, cContent);
    await add(ctx, ['b.txt', 'c.txt']);
    clock += 60;
    const c2 = (
      await commit(ctx, {
        message: 'c2 fan-out edit',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      })
    ).id;
    return { ctx, c1, c2 };
  };

  describe('When blaming the less similar add', () => {
    it('Then its kept lines follow to the deleted source, not the commit that added it', async () => {
      // Arrange
      const sut = blame;
      const { ctx, c1, c2 } = await buildFanOutEdit();

      // Act
      const result = await sut(ctx, 'b.txt');

      // Assert — the deleted source's 8 kept lines, then b.txt's own 2 new lines
      expect(committedLines(result).map((l) => l.commit)).toEqual([
        ...Array(8).fill(c1),
        ...Array(2).fill(c2),
      ]);
      expect(result.lines.map((l) => l.sourcePath)).toEqual([
        ...Array(8).fill('a.txt'),
        ...Array(2).fill('b.txt'),
      ]);
    });
  });

  describe('When blaming the more similar add', () => {
    it('Then the rename-with-edit is followed', async () => {
      // Arrange
      const sut = blame;
      const { ctx, c1, c2 } = await buildFanOutEdit();

      // Act
      const result = await sut(ctx, 'c.txt');

      // Assert — the deleted source's 9 kept lines, then c.txt's own 1 new line
      expect(committedLines(result).map((l) => l.commit)).toEqual([...Array(9).fill(c1), c2]);
      expect(result.lines.map((l) => l.sourcePath)).toEqual([...Array(9).fill('a.txt'), 'c.txt']);
    });
  });
});

describe('Given a file deleted and its identical content added at three paths in one commit', () => {
  const buildFanOutCopies = async () => {
    const ctx = await seed();
    const c1 = await commitFile(ctx, 'c1', 'a/Foo.meta', 'x\n');
    await rm(ctx, ['a/Foo.meta']);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b/A.meta`, 'x\n');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b/B.meta`, 'x\n');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b/C.meta`, 'x\n');
    await add(ctx, ['b/A.meta', 'b/B.meta', 'b/C.meta']);
    clock += 60;
    await commit(ctx, {
      message: 'c2 fan-out copy',
      author: ident('c2', clock),
      committer: ident('c2', clock),
    });
    return { ctx, c1 };
  };

  describe('When blaming each added copy', () => {
    it.each(['b/A.meta', 'b/B.meta', 'b/C.meta'])(
      'Then %s follows to the deleted source',
      async (copy) => {
        // Arrange
        const sut = blame;
        const { ctx, c1 } = await buildFanOutCopies();

        // Act
        const result = await sut(ctx, copy);

        // Assert
        expect(committedLines(result).map((l) => l.commit)).toEqual([c1]);
        expect(result.lines[0]!.sourcePath).toBe('a/Foo.meta');
      },
    );
  });
});

describe('Given a deleted source whose basename matches the blamed path competing with a more similar one', () => {
  const buildBasenameCompetition = async (): Promise<{
    ctx: Context;
    c1: ObjectId;
    c2: ObjectId;
  }> => {
    const ctx = await seed();
    const basenameLine = (i: number, edited: boolean): string =>
      edited ? `edited line ${i}` : `body line ${i}`;
    const basenameContent = (editedCount: number): string =>
      `${Array.from({ length: 20 }, (_, i) => basenameLine(i, i < editedCount)).join('\n')}\n`;
    clock += 60;
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/foo.c`, basenameContent(4));
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/bar.c`, basenameContent(1));
    await add(ctx, ['a/foo.c', 'a/bar.c']);
    const c1 = (
      await commit(ctx, {
        message: 'c1 add a/foo.c and a/bar.c',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      })
    ).id;
    await rm(ctx, ['a/foo.c', 'a/bar.c']);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b/foo.c`, basenameContent(0));
    await add(ctx, ['b/foo.c']);
    clock += 60;
    const c2 = (
      await commit(ctx, {
        message: 'c2 move to b/foo.c',
        author: ident('c2', clock),
        committer: ident('c2', clock),
      })
    ).id;
    return { ctx, c1, c2 };
  };

  describe('When blaming the destination path', () => {
    it('Then the followed source path is the basename match, not the higher-scoring competitor', async () => {
      // Arrange
      const sut = blame;
      const { ctx, c1, c2 } = await buildBasenameCompetition();

      // Act
      const result = await sut(ctx, 'b/foo.c');

      // Assert — the 4 lines edited only in a/foo.c are new at c2; the 16 shared
      // lines follow the basename match a/foo.c at c1, not the higher-scoring a/bar.c
      expect(committedLines(result).map((l) => l.commit)).toEqual([
        ...Array(4).fill(c2),
        ...Array(16).fill(c1),
      ]);
      expect(result.lines.map((l) => l.sourcePath)).toEqual([
        ...Array(4).fill('b/foo.c'),
        ...Array(16).fill('a/foo.c'),
      ]);
    });
  });
});

describe('Given a multi-commit file and a line range', () => {
  const buildThreeLineFile = async (): Promise<{
    ctx: Context;
    c1: ObjectId;
    c2: ObjectId;
  }> => {
    const ctx = await seed();
    const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\n');
    const c2 = await commitFile(ctx, 'c2', 'f.txt', 'a\nb-mod\nc\n');
    return { ctx, c1, c2 };
  };

  describe('When blaming within the range', () => {
    it('Then only in-range lines are reported with authorship preserved', async () => {
      // Arrange
      const { ctx, c2 } = await buildThreeLineFile();

      // Act
      const result = await blame(ctx, 'f.txt', { range: { start: 2, end: 2 } });

      // Assert
      expect(result.lines.map((l) => l.finalLine)).toEqual([2]);
      expect(committedLines(result)[0]!.commit).toBe(c2);
    });

    it('Then a multi-line range keeps each line on its own commit', async () => {
      // Arrange
      const { ctx, c1, c2 } = await buildThreeLineFile();

      // Act
      const result = await blame(ctx, 'f.txt', { range: { start: 1, end: 2 } });

      // Assert
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2]);
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c2]);
    });

    it('Then an end past the last line is clamped to the file length', async () => {
      // Arrange
      const { ctx } = await buildThreeLineFile();

      // Act
      const result = await blame(ctx, 'f.txt', { range: { start: 2, end: 100 } });

      // Assert
      expect(result.lines.map((l) => l.finalLine)).toEqual([2, 3]);
    });
  });

  describe('When the range is inverted', () => {
    it('Then the bounds are swapped and the resulting window is blamed', async () => {
      // Arrange
      const { ctx, c1, c2 } = await buildThreeLineFile();

      // Act
      const result = await blame(ctx, 'f.txt', { range: { start: 3, end: 1 } });

      // Assert
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2, 3]);
      expect(committedLines(result).map((l) => l.commit)).toEqual([c1, c2, c1]);
    });
  });

  describe('When the range is invalid', () => {
    it.each([
      {
        label: 'a start below 1',
        range: { start: 0, end: 2 },
        reason: 'invalid line number: 0',
      },
      {
        label: 'a negative start',
        range: { start: -1, end: 3 },
        reason: 'invalid line number: -1',
      },
      {
        label: 'an end below 1',
        range: { start: 1, end: 0 },
        reason: 'invalid line number: 0',
      },
      {
        label: 'a start below 1 that also exceeds the file length',
        range: { start: 0, end: 10 },
        reason: 'invalid line number: 0',
      },
      {
        label: 'a start past the last line',
        range: { start: 10, end: 12 },
        reason: 'file has only 3 lines',
      },
      {
        label: 'a non-integer bound',
        range: { start: 1.5, end: 2 },
        reason: 'line numbers must be integers',
      },
      {
        label: 'a non-integer end',
        range: { start: 1, end: 2.5 },
        reason: 'line numbers must be integers',
      },
    ])('Then it refuses with INVALID_OPTION ($label)', async ({ range, reason }) => {
      // Arrange
      const { ctx } = await buildThreeLineFile();

      // Act + Assert
      await expect(blame(ctx, 'f.txt', { range })).rejects.toMatchObject({
        data: { code: 'INVALID_OPTION', option: '-L', reason },
      });
    });
  });
});

describe('Given four commits that each append one new line', () => {
  describe('When blaming only the window covering the last line', () => {
    it('Then only the introducing suspect is read and earlier ancestors are never walked', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'line1\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2\n');
      await commitFile(ctx, 'c3', 'f.txt', 'line1\nline2\nline3\n');
      const c4 = await commitFile(ctx, 'c4', 'f.txt', 'line1\nline2\nline3\nline4\n');
      const readCommitDataSpy = vi.spyOn(historyRewriteMod, 'readCommitData');

      // Act
      const result = await blame(ctx, 'f.txt', { range: { start: 4, end: 4 } });

      // Assert
      const readsOf = (id: ObjectId): number =>
        readCommitDataSpy.mock.calls.filter(([, calledId]) => calledId === id).length;
      expect(result.lines.map((l) => l.finalLine)).toEqual([4]);
      expect(committedLines(result)[0]!.commit).toBe(c4);
      expect(readsOf(c2)).toBe(0);
      expect(readsOf(c1)).toBe(0);
      readCommitDataSpy.mockRestore();
    });
  });
});

const write = (ctx: Context, path: string, content: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

describe('Given a worktree blame on a clean tree', () => {
  describe('When blaming with the worktree option', () => {
    it('Then the result is identical to blaming HEAD', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result).toEqual(await blame(ctx, 'f.txt'));
      expect(result.lines.every((l) => l.committed)).toBe(true);
    });
  });
});

describe('Given core.autocrlf true, a committed LF file and its CRLF worktree copy with a third line', () => {
  describe('When blame runs on the working tree', () => {
    it('Then lines 1–2 are attributed to the commit and line 3 is uncommitted', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tautocrlf = true\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'a\r\nb\r\nc\r\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, true, false]);
      expect(result.lines.map((l) => text(l.content))).toEqual(['a\n', 'b\n', 'c\n']);
      expect(
        committedLines({ ...result, lines: result.lines.slice(0, 2) }).map((l) => l.commit),
      ).toEqual([c1, c1]);
    });
  });
});

describe('Given text=auto, a committed CRLF file recorded at stage 0', () => {
  describe('When blame runs on the working tree with one CRLF line added', () => {
    it('Then the unchanged lines keep their commit and only the added line is uncommitted', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\r\nb\r\n');
      await write(ctx, '.gitattributes', '* text=auto\n');
      await write(ctx, 'f.txt', 'a\r\nb\r\nc\r\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, true, false]);
      expect(
        committedLines({ ...result, lines: result.lines.slice(0, 2) }).map((l) => l.commit),
      ).toEqual([c1, c1]);
    });
  });
});

describe('Given text=auto, a committed CRLF file and an index recording an LF base at stage 1 and the CRLF copy at stage 2', () => {
  describe('When blame runs on the working tree with the same CRLF copy', () => {
    it('Then the stage-2 blob keeps the CRLF and every line is committed', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\r\nb\r\n');
      const { entries } = await readIndex(ctx);
      const baseId = await writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: new TextEncoder().encode('a\nb\n'),
      });
      const atStage = (stage: 1 | 2, id?: ObjectId) =>
        entries.map((entry) => ({
          ...entry,
          id: id ?? entry.id,
          flags: { ...entry.flags, stage },
        }));
      await ctx.fs.write(
        `${ctx.layout.gitDir}/index`,
        await serializeIndexFixtureAsync(
          {
            version: 2,
            entries: [...atStage(1, baseId), ...atStage(2)],
            extensions: [],
            trailerSha: new Uint8Array(0),
          },
          ctx,
        ),
      );
      await write(ctx, '.gitattributes', '* text=auto\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, true]);
    });
  });
});

describe('Given text=auto, a committed LF file beside a committed CRLF file in the index', () => {
  describe('When blame runs on the CRLF file with one CRLF line added', () => {
    it('Then the index rule is read from the blamed path and the unchanged lines stay committed', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c0', 'a.txt', 'x\n');
      await commitFile(ctx, 'c1', 'f.txt', 'a\r\nb\r\n');
      await write(ctx, '.gitattributes', '* text=auto\n');
      await write(ctx, 'f.txt', 'a\r\nb\r\nc\r\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, true, false]);
    });
  });
});

describe('Given no conversion, a committed LF file and its CRLF worktree copy', () => {
  describe('When blame runs on the working tree', () => {
    it('Then every line is uncommitted', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'a\r\nb\r\nc\r\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([false, false, false]);
    });
  });
});

describe('Given a bare repository (no work tree)', () => {
  describe('When blaming with the worktree option', () => {
    it('Then it blames HEAD instead of refusing', async () => {
      // Arrange
      const seeded = await seed();
      await commitFile(seeded, 'c1', 'f.txt', 'a\nb\n');
      const ctx = asBareContext(seeded);

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert — identical to blaming HEAD directly; no work tree was consulted.
      expect(result).toEqual(await blame(ctx, 'f.txt'));
      expect(result.lines.every((l) => l.committed)).toBe(true);
    });
  });
});

describe('Given a tracked file modified in the worktree but not committed', () => {
  describe('When blaming the worktree', () => {
    it('Then the changed line blames the pseudo-commit and the rest their commits', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\n');
      await write(ctx, 'f.txt', 'a\nB\nc\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, false, true]);
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2, 3]);
      expect(result.lines[0]).toMatchObject({ committed: true, commit: c1 });
      expect(result.lines[2]).toMatchObject({ committed: true, commit: c1 });
      const changed = result.lines[1]!;
      expect(changed.committed).toBe(false);
      expect(changed.sourceLine).toBe(2);
      expect(text(changed.content)).toBe('B\n');
      expect(changed.previous).toEqual({ commit: c1, path: 'f.txt' });
    });
  });

  describe('When a new line is appended in the worktree', () => {
    it('Then the appended line blames the pseudo-commit with HEAD as previous', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      await write(ctx, 'f.txt', 'a\nb\nc\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, true, false]);
      const appended = result.lines[2]!;
      expect(appended.finalLine).toBe(3);
      expect(appended.sourceLine).toBe(3);
      expect(text(appended.content)).toBe('c\n');
      expect(appended.previous).toEqual({ commit: c1, path: 'f.txt' });
    });
  });
});

describe('Given a new file staged but never committed', () => {
  describe('When blaming the worktree', () => {
    it('Then every line blames the pseudo-commit with no previous', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'other.txt', 'x\n');
      await write(ctx, 'new.txt', 'p\nq\n');
      await add(ctx, ['new.txt']);

      // Act
      const result = await blame(ctx, 'new.txt', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([false, false]);
      expect(result.lines.map((l) => l.finalLine)).toEqual([1, 2]);
      expect(result.lines.map((l) => l.sourceLine)).toEqual([1, 2]);
      expect(result.lines.every((l) => l.previous === undefined)).toBe(true);
      expect(result.lines.map((l) => text(l.content))).toEqual(['p\n', 'q\n']);
    });
  });
});

describe('Given a raw LF file and a committed CRLF one with its U+FFFD spelling', () => {
  describe('When blame runs on the unchanged CRLF file under core.autocrlf', () => {
    it('Then the blob of the file itself keeps the CRLF and every line is committed', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f\uFFFD', 'a\r\nb\r\n');
      await trackRaw(ctx, ['f\uDCE9'], '');
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tautocrlf = true\n');

      // Act
      const result = await blame(ctx, 'f\uFFFD', { worktree: true });

      // Assert
      expect(result.lines.map((l) => l.committed)).toEqual([true, true]);
    });
  });
});

describe('Given a committed symlink whose target changed in the worktree', () => {
  describe('When blaming the worktree', () => {
    it('Then the link blames the pseudo-commit with its new target as content', async () => {
      // Arrange — commit a symlink, then repoint it in the worktree
      const ctx = await seed();
      await ctx.fs.symlink('old/target', `${ctx.layout.workDir}/link`);
      await add(ctx, ['link']);
      clock += 60;
      await commit(ctx, {
        message: 'c1 subject\n\nbody',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      await ctx.fs.rm(`${ctx.layout.workDir}/link`);
      await ctx.fs.symlink('new/target', `${ctx.layout.workDir}/link`);

      // Act
      const result = await blame(ctx, 'link', { worktree: true });

      // Assert — a symlink's content is its target string (no trailing newline)
      expect(result.lines.map((l) => l.committed)).toEqual([false]);
      expect(text(result.lines[0]!.content)).toBe('new/target');
    });
  });
});

describe('Given a committed file replaced by a link whose target holds a byte that is not UTF-8', () => {
  describe('When blaming the worktree', () => {
    it('Then the line holds the byte', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'link', 'old\n');
      await ctx.fs.rm(`${ctx.layout.workDir}/link`);
      await ctx.fs.symlink('to\uDCE9', `${ctx.layout.workDir}/link`);
      const sut = blame;

      // Act
      const result = await sut(ctx, 'link', { worktree: true });

      // Assert
      expect(result.lines.map((line) => [...line.content])).toEqual([[0x74, 0x6f, 0xe9]]);
    });
  });
});

describe('Given a committed symlink whose target changed in the worktree (no-dereference audit)', () => {
  describe('When blaming the worktree, and ctx.fs.read is wired to fail on the symlink path', () => {
    it('Then it never dereferences the link', async () => {
      // Arrange — commit a symlink, then repoint it in the worktree
      const ctx = await seed();
      await ctx.fs.symlink('old/target', `${ctx.layout.workDir}/link`);
      await add(ctx, ['link']);
      clock += 60;
      await commit(ctx, {
        message: 'c1 subject\n\nbody',
        author: ident('c1', clock),
        committer: ident('c1', clock),
      });
      await ctx.fs.rm(`${ctx.layout.workDir}/link`);
      await ctx.fs.symlink('new/target', `${ctx.layout.workDir}/link`);
      const guarded = refuseReadOnSymlink(ctx, `${ctx.layout.workDir}/link`);

      // Act
      const result = await blame(guarded, 'link', { worktree: true });

      // Assert — a symlink's content is its target string (no trailing newline)
      expect(result.lines.map((l) => l.committed)).toEqual([false]);
      expect(text(result.lines[0]!.content)).toBe('new/target');
    });
  });
});

describe('Given a worktree blame and a line range', () => {
  describe('When the range spans a committed and an uncommitted line', () => {
    it('Then both are reported with their respective attribution', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'a\nb\nc\nd\n');
      await write(ctx, 'f.txt', 'a\nB\nc\nD\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true, range: { start: 2, end: 3 } });

      // Assert
      expect(result.lines.map((l) => l.finalLine)).toEqual([2, 3]);
      expect(result.lines[0]).toMatchObject({ committed: false });
      expect(result.lines[1]).toMatchObject({ committed: true, commit: c1 });
    });
  });

  describe('When the range spans two committed edits either side of an uncommitted line', () => {
    it('Then each line in the window carries its own attribution, uncommitted in the middle', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'b0', 'f.txt', 'a\nb\nc\nd\ne\n');
      const b1 = await commitFile(ctx, 'b1', 'f.txt', 'a\nB\nc\nd\ne\n');
      const b2 = await commitFile(ctx, 'b2', 'f.txt', 'a\nB\nc\nD\ne\n');
      await write(ctx, 'f.txt', 'a\nB\nC\nD\ne\n');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true, range: { start: 2, end: 4 } });

      // Assert
      expect(result.lines.map((l) => l.finalLine)).toEqual([2, 3, 4]);
      expect(result.lines[0]).toMatchObject({ committed: true, commit: b1 });
      expect(result.lines[1]).toMatchObject({ committed: false });
      expect(result.lines[2]).toMatchObject({ committed: true, commit: b2 });
    });
  });
});

describe('Given a worktree blame with an empty working file', () => {
  describe('When blaming it', () => {
    it('Then no lines are reported', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      await write(ctx, 'f.txt', '');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true });

      // Assert
      expect(result.lines).toEqual([]);
    });
  });

  describe('When blaming it with a line range', () => {
    it('Then it refuses with INVALID_OPTION file has only 0 lines', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\nb\n');
      await write(ctx, 'f.txt', '');

      // Act + Assert
      await expect(
        blame(ctx, 'f.txt', { worktree: true, range: { start: 1, end: 1 } }),
      ).rejects.toMatchObject({
        data: { code: 'INVALID_OPTION', option: '-L', reason: 'file has only 0 lines' },
      });
    });
  });
});

describe('Given four commits that each append one new line, blamed via the worktree', () => {
  describe('When blaming only the window covering the last line', () => {
    it('Then only the introducing suspect is read and earlier ancestors are never walked', async () => {
      // Arrange
      const ctx = await seed();
      const c1 = await commitFile(ctx, 'c1', 'f.txt', 'line1\n');
      const c2 = await commitFile(ctx, 'c2', 'f.txt', 'line1\nline2\n');
      await commitFile(ctx, 'c3', 'f.txt', 'line1\nline2\nline3\n');
      const c4 = await commitFile(ctx, 'c4', 'f.txt', 'line1\nline2\nline3\nline4\n');
      const readCommitDataSpy = vi.spyOn(historyRewriteMod, 'readCommitData');

      // Act
      const result = await blame(ctx, 'f.txt', { worktree: true, range: { start: 4, end: 4 } });

      // Assert
      const readsOf = (id: ObjectId): number =>
        readCommitDataSpy.mock.calls.filter(([, calledId]) => calledId === id).length;
      expect(result.lines.map((l) => l.finalLine)).toEqual([4]);
      expect(result.lines[0]).toMatchObject({ committed: true, commit: c4 });
      expect(readsOf(c2)).toBe(0);
      expect(readsOf(c1)).toBe(0);
      readCommitDataSpy.mockRestore();
    });
  });
});

describe('Given a worktree blame that cannot resolve the path', () => {
  describe('When blaming with the worktree option', () => {
    it.each([
      {
        label: 'an untracked file',
        arrange: async (ctx: Context): Promise<void> => {
          await commitFile(ctx, 'c1', 'other.txt', 'x\n');
          await write(ctx, 'untracked.txt', 'a\n');
        },
        path: 'untracked.txt',
        expected: { code: 'PATH_NOT_IN_TREE', rev: 'HEAD', path: 'untracked.txt' },
      },
      {
        label: 'an untracked file beside a staged raw one that decodes to its name',
        arrange: async (ctx: Context): Promise<void> => {
          await commitFile(ctx, 'c1', 'other.txt', 'x\n');
          await trackRaw(ctx, ['f\uDCE9'], '');
          await write(ctx, 'f\uFFFD', 'a\n');
        },
        path: 'f\uFFFD',
        expected: { code: 'PATH_NOT_IN_TREE', rev: 'HEAD', path: 'f\\xFFFD' },
      },
      {
        label: 'a tracked file deleted from disk',
        arrange: async (ctx: Context): Promise<void> => {
          await commitFile(ctx, 'c1', 'f.txt', 'a\n');
          await ctx.fs.rm(`${ctx.layout.workDir}/f.txt`);
        },
        path: 'f.txt',
        expected: { code: 'WORKTREE_FILE_ABSENT', path: 'f.txt' },
      },
      {
        // An unborn HEAD: a working file present must not mask the refusal.
        label: 'an unborn HEAD (a working file is present but there is no commit yet)',
        arrange: async (ctx: Context): Promise<void> => {
          await write(ctx, 'f.txt', 'a\n');
        },
        path: 'f.txt',
        expected: { code: 'REF_NOT_FOUND' },
      },
    ])('Then it refuses ($label)', async ({ arrange, path, expected }) => {
      // Arrange
      const ctx = await seed();
      await arrange(ctx);

      // Act + Assert
      await expect(blame(ctx, path, { worktree: true })).rejects.toMatchObject({
        data: expected,
      });
    });
  });
});

describe('Given a worktree blame on a path that escapes the repository', () => {
  describe('When the path traverses upward', () => {
    it('Then it refuses with PATHSPEC_OUTSIDE_REPO before reading the filesystem', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\n');

      // Act + Assert
      await expect(blame(ctx, '../escape.txt', { worktree: true })).rejects.toMatchObject({
        data: { code: 'PATHSPEC_OUTSIDE_REPO' },
      });
    });
  });

  describe('When the path targets the .git directory', () => {
    it('Then it refuses with PATHSPEC_OUTSIDE_REPO', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\n');

      // Act + Assert
      await expect(blame(ctx, '.git/config', { worktree: true })).rejects.toMatchObject({
        data: { code: 'PATHSPEC_OUTSIDE_REPO' },
      });
    });
  });
});

describe('Given the worktree option combined with an explicit revision', () => {
  describe('When blaming', () => {
    it('Then it refuses the contradictory combination with INVALID_OPTION', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'a\n');

      // Act + Assert
      await expect(blame(ctx, 'f.txt', { worktree: true, rev: 'HEAD' })).rejects.toMatchObject({
        data: {
          code: 'INVALID_OPTION',
          option: 'worktree',
          reason: 'cannot combine with a revision',
        },
      });
    });
  });
});

describe('Given a bare repository holding a committed file', () => {
  describe('When blaming the file with no options', () => {
    it('Then it resolves against HEAD instead of refusing', async () => {
      // Arrange
      const seeded = await seed();
      const c1 = await commitFile(seeded, 'c1', 'f.txt', 'line1\n');
      const ctx = asBareContext(seeded);

      // Act
      const result = await blame(ctx, 'f.txt');

      // Assert
      const lines = committedLines(result);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.commit).toBe(c1);
    });
  });
});

describe('Given a worktree-less repository that is NOT bare', () => {
  describe('When blaming with the worktree option', () => {
    it('Then throws WORK_TREE_REQUIRED naming the blame operation', async () => {
      // Arrange — bare stays false so the HEAD-seeding bare branch cannot
      // absorb the call; only the work-tree gate can be the cause.
      const seeded = await seed();
      await commitFile(seeded, 'c1', 'f.txt', 'line1\n');
      const { workDir: _workDir, ...worktreeLess } = seeded.layout;
      const ctx: Context = { ...seeded, layout: { ...worktreeLess, bare: false } };

      // Act
      let caught: unknown;
      try {
        await blame(ctx, 'f.txt', { worktree: true });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toMatchObject({
        code: 'WORK_TREE_REQUIRED',
        operation: 'blame',
      });
    });
  });
});

describe('Given a merge of two equal-date parents whose own parents are missing', () => {
  const writeFileTree = async (ctx: Context, content: string): Promise<ObjectId> => {
    const blobId = await writeObject(ctx, {
      type: 'blob',
      id: '' as ObjectId,
      content: new TextEncoder().encode(content),
    } as Blob);
    return writeObject(ctx, {
      type: 'tree',
      id: '' as ObjectId,
      entries: [treeEntry(FILE_MODE.REGULAR, 'f', blobId)],
    } as Tree);
  };
  const commitAt = (ctx: Context, tree: ObjectId, parents: ObjectId[], message: string) =>
    createCommit(ctx, {
      tree,
      parents,
      author: ident('same', 1_700_000_000),
      committer: ident('same', 1_700_000_000),
      message,
    });

  describe('When the merge lists the higher-oid parent first', () => {
    it('Then each side keeps its lines and the unreadable parents are reported in walk order', async () => {
      // Arrange
      const base = await seed();
      const warnings: Array<readonly [string, unknown]> = [];
      const ctx: Context = {
        ...base,
        logger: { warn: (message, context) => warnings.push([message, context]) },
      };
      const missingOfA = '1'.repeat(40) as ObjectId;
      const missingOfB = '2'.repeat(40) as ObjectId;
      const a = await commitAt(ctx, await writeFileTree(ctx, 'A\n2\n3\n'), [missingOfA], 'a');
      const b = await commitAt(ctx, await writeFileTree(ctx, '1\n2\nB\n'), [missingOfB], 'b');
      const [low, high] = a < b ? [a, b] : [b, a];
      const [missingOfHigh, missingOfLow] =
        high === a ? [missingOfA, missingOfB] : [missingOfB, missingOfA];
      const merge = await commitAt(ctx, await writeFileTree(ctx, 'A\n2\nB\n'), [high, low], 'm');

      // Act
      const result = await blame(ctx, 'f', { rev: merge });

      // Assert
      expect(committedLines(result).map((line) => line.commit)).toEqual([a, high, b]);
      expect(committedLines(result).map((line) => line.boundary)).toEqual([false, false, false]);
      expect(warnings).toEqual([
        [`Could not read ${missingOfHigh}`, { id: missingOfHigh }],
        [`Could not read ${missingOfLow}`, { id: missingOfLow }],
      ]);
    });
  });

  describe('When a parent names an object that is not a commit', () => {
    it('Then the child keeps every line and the parent is reported as not a commit', async () => {
      // Arrange
      const base = await seed();
      const warnings: string[] = [];
      const ctx: Context = { ...base, logger: { warn: (message) => warnings.push(message) } };
      const notCommit = await writeFileTree(ctx, '1\n2\n');
      const child = await commitAt(ctx, await writeFileTree(ctx, 'A\n2\n'), [notCommit], 'c');

      // Act
      const result = await blame(ctx, 'f', { rev: child });

      // Assert
      expect(committedLines(result).map((line) => line.commit)).toEqual([child, child]);
      expect(warnings).toEqual([`Object ${notCommit} not a commit`]);
    });
  });

  describe('When a parent object is corrupt', () => {
    it('Then blame refuses as git dies on the corrupt object', async () => {
      // Arrange
      const ctx = await seed();
      const corrupt = '4'.repeat(40) as ObjectId;
      await ctx.fs.write(
        `${ctx.layout.gitDir}/objects/${corrupt.slice(0, 2)}/${corrupt.slice(2)}`,
        new TextEncoder().encode('not zlib'),
      );
      const child = await commitAt(ctx, await writeFileTree(ctx, 'A\n'), [corrupt], 'c');

      // Act
      let caught: unknown;
      try {
        await blame(ctx, 'f', { rev: child });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data.code).toBe('DECOMPRESS_FAILED');
    });
  });

  describe('When a readable parent misses its own tree', () => {
    it('Then blame refuses on the missing tree', async () => {
      // Arrange
      const ctx = await seed();
      const missingTree = '3'.repeat(40) as ObjectId;
      const parent = await commitAt(ctx, missingTree, [], 'p');
      const child = await commitAt(ctx, await writeFileTree(ctx, 'A\n'), [parent], 'c');

      // Act
      let caught: unknown;
      try {
        await blame(ctx, 'f', { rev: child });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missingTree });
    });
  });
});

const tagBody = (target: string): Uint8Array =>
  new TextEncoder().encode(
    `object ${target}\ntype commit\ntag x\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
  );

interface CorruptTagRef {
  readonly ctx: Context;
  readonly warnings: string[];
  readonly tagId: ObjectId | undefined;
  readonly target: string;
}

/** A branch x and a tag ref x that win the ladder: the tag names `target` in its body, or is a bare ref to it. */
const seedAmbiguousTagRef = async (target: string, bare = false): Promise<CorruptTagRef> => {
  const ctx = await seed();
  const head = await commitFile(ctx, 'c1', 'f', 'a\n');
  const warnings: string[] = [];
  const logged = { ...ctx, logger: { warn: (message: string) => void warnings.push(message) } };
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/x`, `${head}\n`);
  const tagId = bare ? undefined : await writeRawObjectBytes(ctx, 'tag', tagBody(target));
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/x`, `${tagId ?? target}\n`);
  return { ctx: logged, warnings, tagId, target };
};

const refusalOf = async (read: () => Promise<unknown>): Promise<unknown> => {
  try {
    await read();
  } catch (error) {
    return (error as TsgitError).data;
  }
  return undefined;
};

describe.each([
  { variant: 'non-hex', target: 'z'.repeat(40), bare: false },
  { variant: 'truncated', target: 'abc', bare: false },
  { variant: 'missing', target: 'b'.repeat(40), bare: true },
])('Given a tag ref x naming a $variant object ahead of branch x', ({ target, bare }) => {
  describe('When blame reads f at x', () => {
    it('Then it refuses BAD_OBJECT { revision: x } after warning the ambiguity', async () => {
      // Arrange
      const { ctx, warnings } = await seedAmbiguousTagRef(target, bare);
      const sut = blame;

      // Act
      const result = await refusalOf(() => sut(ctx, 'f', { rev: 'x' }));

      // Assert
      expect(result).toEqual({ code: 'BAD_OBJECT', revision: 'x' });
      expect(warnings).toEqual(["refname 'x' is ambiguous."]);
    });
  });
});

describe('Given a tag ref x whose target object is missing', () => {
  describe('When blame reads f at x', () => {
    it('Then it refuses BLAME_NON_COMMIT { revision: x }', async () => {
      // Arrange
      const { ctx } = await seedAmbiguousTagRef('a'.repeat(40));
      const sut = blame;

      // Act
      const result = await refusalOf(() => sut(ctx, 'f', { rev: 'x' }));

      // Assert
      expect(result).toEqual({ code: 'BLAME_NON_COMMIT', revision: 'x' });
    });
  });
});

describe('Given a tag target whose read fails without a code', () => {
  describe('When blame reads f at x', () => {
    it('Then the failure propagates', async () => {
      // Arrange
      const { ctx } = await seedAmbiguousTagRef('a'.repeat(40));
      const real = readObjectMod.readObject;
      const failure = new Error('disk gone');
      vi.spyOn(readObjectMod, 'readObject').mockImplementation((c, id) =>
        id === 'a'.repeat(40) ? Promise.reject(failure) : real(c, id),
      );
      const sut = blame;

      // Act
      const result = await sut(ctx, 'f', { rev: 'x' }).catch((error: unknown) => error);

      // Assert
      expect(result).toBe(failure);
      vi.restoreAllMocks();
    });
  });
});

const rawTag = (ctx: Context, body: string): Promise<ObjectId> =>
  writeRawObjectBytes(ctx, 'tag', new TextEncoder().encode(body));

const treeOfHead = async (ctx: Context, head: ObjectId): Promise<ObjectId> => {
  const object = await readObjectMod.readObject(ctx, head);
  if (object.type !== 'commit') throw new Error(`expected a commit: ${head}`);
  return object.data.tree;
};

describe('Given a revision that reads but does not peel to a commit', () => {
  describe('When blame reads f at an annotated tag of a tree', () => {
    it("Then it refuses BLAME_NON_COMMIT { revision: 't' }", async () => {
      // Arrange
      const ctx = await seed();
      const tree = await treeOfHead(ctx, await commitFile(ctx, 'c1', 'f', 'a\n'));
      const tag = await rawTag(
        ctx,
        `object ${tree}\ntype tree\ntag t\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
      );
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/t`, `${tag}\n`);
      const sut = blame;

      // Act
      const result = await refusalOf(() => sut(ctx, 'f', { rev: 't' }));

      // Assert
      expect(result).toEqual({ code: 'BLAME_NON_COMMIT', revision: 't' });
    });
  });

  describe('When blame reads f at a tree by its id', () => {
    it('Then it refuses BLAME_NON_COMMIT naming the id', async () => {
      // Arrange
      const ctx = await seed();
      const tree = await treeOfHead(ctx, await commitFile(ctx, 'c1', 'f', 'a\n'));
      const sut = blame;

      // Act
      const result = await refusalOf(() => sut(ctx, 'f', { rev: tree }));

      // Assert
      expect(result).toEqual({ code: 'BLAME_NON_COMMIT', revision: tree });
    });
  });

  describe('When blame reads f at a tag naming a tag whose object line does not parse', () => {
    it("Then it refuses BLAME_NON_COMMIT { revision: 'outer' }", async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f', 'a\n');
      const inner = await rawTag(
        ctx,
        `object ${'z'.repeat(40)}\ntype commit\ntag x\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
      );
      const outer = await rawTag(
        ctx,
        `object ${inner}\ntype tag\ntag outer\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
      );
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/outer`, `${outer}\n`);
      const sut = blame;

      // Act
      const result = await refusalOf(() => sut(ctx, 'f', { rev: 'outer' }));

      // Assert
      expect(result).toEqual({ code: 'BLAME_NON_COMMIT', revision: 'outer' });
    });
  });
});

describe('Given an annotated tag tb of a blob', () => {
  describe('When blame reads f at tb', () => {
    it("Then it refuses BLAME_NON_COMMIT { revision: 'tb' }", async () => {
      // Arrange
      const ctx = await seed();
      const tree = await treeOfHead(ctx, await commitFile(ctx, 'c1', 'f', 'a\n'));
      const treeObject = await readObjectMod.readObject(ctx, tree);
      if (treeObject.type !== 'tree') throw new Error('expected a tree');
      const blob = treeObject.entries.find((entry) => entry.name === 'f')?.id;
      if (blob === undefined) throw new Error('no entry f');
      const tag = await rawTag(
        ctx,
        `object ${blob}\ntype blob\ntag tb\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
      );
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/tb`, `${tag}\n`);
      const sut = blame;

      // Act
      const result = await refusalOf(() => sut(ctx, 'f', { rev: 'tb' }));

      // Assert
      expect(result).toEqual({ code: 'BLAME_NON_COMMIT', revision: 'tb' });
    });
  });
});

// git blames lines 1 to 9 as these commits under each setting of diff.indentHeuristic.
const seedTwinBlock = async (): Promise<{
  ctx: Context;
  off: ReadonlyArray<ObjectId>;
  on: ReadonlyArray<ObjectId>;
}> => {
  const ctx = await seed();
  const c1 = await commitFile(ctx, 'c1', 'f.txt', 'x\n\nf {\na\n}\n');
  const c2 = await commitFile(ctx, 'c2', 'f.txt', 'x\n\nf {\nb\n}\n\nf {\na\n}\n');
  return {
    ctx,
    off: [c1, c1, c1, c2, c2, c2, c2, c1, c1],
    on: [c1, c1, c2, c2, c2, c2, c1, c1, c1],
  };
};

describe('Given a block added above its twin', () => {
  describe.each([
    { setting: 'no indentHeuristic', config: '', expected: 'on' },
    { setting: 'indentHeuristic = false', config: '\tindentHeuristic = false\n', expected: 'off' },
    {
      setting: 'true then false',
      config: '\tindentHeuristic = true\n\tindentHeuristic = false\n',
      expected: 'off',
    },
    {
      setting: 'false then a valueless key',
      config: '\tindentHeuristic = false\n\tindentHeuristic\n',
      expected: 'on',
    },
  ] as const)('When blaming with $setting', ({ config, expected }) => {
    it.each([false, true])(
      `Then the group sits where git puts it, heuristic ${expected} (worktree: %s)`,
      async (worktree) => {
        // Arrange
        const fixture = await seedTwinBlock();
        await write(fixture.ctx, '.git/config', `[diff]\n${config}`);

        // Act
        const result = await blame(fixture.ctx, 'f.txt', { worktree });

        // Assert
        expect(committedLines(result).map((l) => l.commit)).toEqual(fixture[expected]);
      },
    );
  });
});

describe('Given a block added above its twin in the working tree alone', () => {
  describe.each([
    { value: 'true', first: 3 },
    { value: 'false', first: 4 },
  ])('When the working tree is blamed with indentHeuristic = $value', ({ value, first }) => {
    it(`Then the four lines from line ${first} on are not committed`, async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1', 'f.txt', 'x\n\nf {\na\n}\n');
      await write(ctx, 'f.txt', 'x\n\nf {\nb\n}\n\nf {\na\n}\n');
      await write(ctx, '.git/config', `[diff]\n\tindentHeuristic = ${value}\n`);
      const sut = blame;

      // Act
      const result = await sut(ctx, 'f.txt', { worktree: true });

      // Assert
      const added = result.lines.filter((line) => !line.committed).map((line) => line.finalLine);
      expect(added).toEqual([first, first + 1, first + 2, first + 3]);
    });
  });
});

describe('Given a tracked file whose name holds a backslash', () => {
  describe('When its work tree content is blamed on a POSIX host', () => {
    it.each([{ path: 'a\\b' }, { path: 'd\\e/x' }])(
      'Then the lines of $path are reported',
      async ({ path }) => {
        // Arrange
        const ctx = await seed();
        await commitFile(ctx, 'c1', path, 'a\nb\n');
        await write(ctx, path, 'a\nB\n');
        const sut = blame;

        // Act
        const result = await sut(ctx, path, { worktree: true });

        // Assert
        expect(result.lines.map((l) => [l.committed, text(l.content)])).toEqual([
          [true, 'a\n'],
          [false, 'B\n'],
        ]);
      },
    );
  });

  describe('When its work tree content is blamed on a Windows path-syntax host', () => {
    it('Then refuses it as outside the repository', async () => {
      // Arrange
      const seeded = await seed();
      await commitFile(seeded, 'c1', 'a\\b', 'a\nb\n');
      const ctx = { ...seeded, windowsPathSyntax: true };
      const sut = blame;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, 'a\\b', { worktree: true });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'PATHSPEC_OUTSIDE_REPO',
        path: 'a\\b',
      });
    });
  });
});
