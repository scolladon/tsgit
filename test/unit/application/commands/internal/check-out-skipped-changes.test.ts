import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkOutSkippedChanges } from '../../../../../src/application/commands/internal/check-out-skipped-changes.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import type { IndexEntry } from '../../../../../src/domain/git-index/index.js';
import { STAGE0_FLAGS } from '../../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FileMode, FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { buildSeededContext } from '../../primitives/fixtures.js';

const writeBlob = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  });

const entryOf = (
  path: string,
  id: ObjectId,
  {
    mode = FILE_MODE.REGULAR,
    skipWorktree = false,
  }: { mode?: FileMode; skipWorktree?: boolean } = {},
): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: { ...STAGE0_FLAGS, skipWorktree },
  path: path as FilePath,
});

const FIRST = 0;
const LAST = 0.999;
const SIDE = '.stash.999999';

const sideCopiesIn = async (ctx: Context, dir: string): Promise<ReadonlyArray<string>> => {
  if (!(await ctx.fs.exists(workPath(ctx, dir)))) return [];
  const entries = await ctx.fs.readdir(workPath(ctx, dir));
  return entries.map((e) => e.name).filter((name) => name.includes('.stash.'));
};

const workPath = (ctx: Context, path: string): string => `${ctx.layout.workDir}/${path}`;
const readWork = async (ctx: Context, path: string): Promise<string> =>
  new TextDecoder().decode(await ctx.fs.read(workPath(ctx, path)));

describe('checkOutSkippedChanges', () => {
  const sut = checkOutSkippedChanges;

  afterEach(() => vi.restoreAllMocks());

  describe('Given a changed skip-worktree entry and no work tree', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then it refuses naming stash apply', async () => {
        // Arrange
        const seeded = await buildSeededContext();
        const { workDir: _workDir, ...bareLayout } = seeded.layout;
        const ctx: Context = { ...seeded, layout: bareLayout };
        const v1 = await writeBlob(ctx, 'one\n');
        const v2 = await writeBlob(ctx, 'two\n');

        // Act
        let caught: unknown;
        try {
          await sut(
            ctx,
            [entryOf('f', v2, { skipWorktree: true })],
            [entryOf('f', v1, { skipWorktree: true })],
          );
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'WORK_TREE_REQUIRED',
          operation: 'stash apply',
        });
      });
    });
  });

  describe('Given a skip-worktree entry whose blob differs from the previous index', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the file holds the blob and the entry loses its bit and records the size', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const v1 = await writeBlob(ctx, 'one\n');
        const v2 = await writeBlob(ctx, 'two two\n');

        // Act
        const result = await sut(
          ctx,
          [entryOf('a/f', v2, { skipWorktree: true })],
          [entryOf('a/f', v1, { skipWorktree: true })],
        );

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('two two\n');
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.flags.skipWorktree).toBe(false);
        expect(result.entries[0]?.id).toBe(v2);
        expect(result.entries[0]?.fileSize).toBe(8);
      });
    });
  });

  describe('Given a pre-merge entry without the bit and a merged entry the merge hid with a new blob', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then nothing is written and the entry loses its bit', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const v1 = await writeBlob(ctx, 'one\n');
        const v2 = await writeBlob(ctx, 'two two\n');

        // Act
        const result = await sut(
          ctx,
          [entryOf('a/f', v2, { skipWorktree: true })],
          [entryOf('a/f', v1)],
        );

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, 'a/f'))).toBe(false);
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.flags.skipWorktree).toBe(false);
        expect(result.entries[0]?.id).toBe(v2);
        expect(result.entries[0]?.fileSize).toBe(0);
        expect(await sideCopiesIn(ctx, 'a')).toEqual([]);
        expect(result.movedAside).toEqual([]);
      });
    });
  });

  describe('Given a skip-worktree entry absent from the previous index', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the file is written and the bit cleared', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const v1 = await writeBlob(ctx, 'new\n');

        // Act
        const result = await sut(ctx, [entryOf('a/n', v1, { skipWorktree: true })], []);

        // Assert
        expect(await readWork(ctx, 'a/n')).toBe('new\n');
        expect(result.entries[0]?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a skip-worktree entry identical to the previous index', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then nothing is written and the entry is returned as it was', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const v1 = await writeBlob(ctx, 'one\n');
        const entry = entryOf('a/f', v1, { skipWorktree: true });

        // Act
        const result = await sut(ctx, [entry], [entry]);

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, 'a/f'))).toBe(false);
        expect(result.entries).toEqual([entry]);
        expect(await sideCopiesIn(ctx, 'a')).toEqual([]);
        expect(result.movedAside).toEqual([]);
      });
    });
  });

  describe('Given a skip-worktree entry whose only change is the mode', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the file is written and the bit cleared', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const v1 = await writeBlob(ctx, 'one\n');

        // Act
        const result = await sut(
          ctx,
          [entryOf('a/f', v1, { mode: FILE_MODE.EXECUTABLE, skipWorktree: true })],
          [entryOf('a/f', v1, { skipWorktree: true })],
        );

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('one\n');
        expect(result.entries[0]?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a changed entry that is not skip-worktree', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then nothing is written and the entry is returned as it was', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const v1 = await writeBlob(ctx, 'one\n');
        const v2 = await writeBlob(ctx, 'two\n');
        const entry = entryOf('a/f', v2);

        // Act
        const result = await sut(ctx, [entry], [entryOf('a/f', v1)]);

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, 'a/f'))).toBe(false);
        expect(result.entries).toEqual([entry]);
        expect(await sideCopiesIn(ctx, 'a')).toEqual([]);
        expect(result.movedAside).toEqual([]);
      });
    });
  });

  describe('Given a changed skip-worktree symlink entry', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the link is created, the stat stays zero and the bit is cleared', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const target = await writeBlob(ctx, 'dest');

        // Act
        const result = await sut(
          ctx,
          [entryOf('a/l', target, { mode: FILE_MODE.SYMLINK, skipWorktree: true })],
          [],
        );

        // Assert
        expect(await ctx.fs.readlink(workPath(ctx, 'a/l'))).toBe('dest');
        expect(result.entries[0]?.fileSize).toBe(0);
        expect(result.entries[0]?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given merged entries carrying a gitattributes blob that sets eol=crlf', () => {
    describe('When a skipped change is checked out', () => {
      it('Then the written file has CRLF line endings', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const attributes = await writeBlob(ctx, '* text eol=crlf\n');
        const content = await writeBlob(ctx, 'a\nb\n');

        // Act
        await sut(
          ctx,
          [entryOf('.gitattributes', attributes), entryOf('a/f', content, { skipWorktree: true })],
          [entryOf('.gitattributes', attributes)],
        );

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given a work-tree .gitattributes that sets no conversion beside a merged one that sets eol=crlf', () => {
    describe('When a changed skipped path is checked out', () => {
      it('Then the path holds the blob as is and the side copy is converted by the merged one', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const attributes = await writeBlob(ctx, '* text eol=crlf\n');
        const content = await writeBlob(ctx, 'a\nb\n');
        await ctx.fs.write(workPath(ctx, '.gitattributes'), new TextEncoder().encode('# none\n'));

        // Act
        await sut(
          ctx,
          [entryOf('.gitattributes', attributes), entryOf('a/f', content, { skipWorktree: true })],
          [entryOf('.gitattributes', attributes)],
        );

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('a\nb\n');
        expect(await readWork(ctx, `a/f${SIDE}`)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given a work-tree .gitattributes that sets eol=crlf beside a merged one that sets none', () => {
    describe('When a changed skipped path is checked out', () => {
      it('Then the path is converted by the work-tree one and the side copy is not', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const attributes = await writeBlob(ctx, '# none\n');
        const content = await writeBlob(ctx, 'a\nb\n');
        await ctx.fs.write(
          workPath(ctx, '.gitattributes'),
          new TextEncoder().encode('* text eol=crlf\n'),
        );

        // Act
        await sut(
          ctx,
          [entryOf('.gitattributes', attributes), entryOf('a/f', content, { skipWorktree: true })],
          [entryOf('.gitattributes', attributes)],
        );

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('a\r\nb\r\n');
        expect(await readWork(ctx, `a/f${SIDE}`)).toBe('a\nb\n');
      });
    });
  });

  describe('Given a changed skip-worktree entry absent from the work tree', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the path and its side copy hold the blob and the pair is reported', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const blob = await writeBlob(ctx, 'new\n');

        // Act
        const result = await sut(ctx, [entryOf('a/f', blob, { skipWorktree: true })], []);

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('new\n');
        expect(await readWork(ctx, `a/f${SIDE}`)).toBe('new\n');
        expect(result.movedAside).toEqual([{ path: 'a/f', to: `a/f${SIDE}` }]);
      });
    });
  });

  describe('Given a present clean file holding the old blob at a changed skipped path', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the side copy holds the new blob and so does the path', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const old = await writeBlob(ctx, 'old\n');
        const fresh = await writeBlob(ctx, 'fresh\n');
        await ctx.fs.writeUtf8(workPath(ctx, 'a/f'), 'old\n');

        // Act
        await sut(
          ctx,
          [entryOf('a/f', fresh, { skipWorktree: true })],
          [entryOf('a/f', old, { skipWorktree: true })],
        );

        // Assert
        expect(await readWork(ctx, `a/f${SIDE}`)).toBe('fresh\n');
        expect(await readWork(ctx, 'a/f')).toBe('fresh\n');
      });
    });
  });

  describe('Given a changed executable skip-worktree entry', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the side copy and the path hold the blob', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const blob = await writeBlob(ctx, 'run\n');

        // Act
        await sut(
          ctx,
          [entryOf('a/f', blob, { mode: FILE_MODE.EXECUTABLE, skipWorktree: true })],
          [],
        );

        // Assert
        expect(await readWork(ctx, `a/f${SIDE}`)).toBe('run\n');
        expect(await readWork(ctx, 'a/f')).toBe('run\n');
      });
    });
  });

  describe('Given a changed skip-worktree symlink entry whose side copy is wanted', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the side copy is a symlink to the same target', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const target = await writeBlob(ctx, 'dest');

        // Act
        await sut(
          ctx,
          [entryOf('a/l', target, { mode: FILE_MODE.SYMLINK, skipWorktree: true })],
          [],
        );

        // Assert
        expect((await ctx.fs.lstat(workPath(ctx, `a/l${SIDE}`))).isSymbolicLink).toBe(true);
        expect(await ctx.fs.readlink(workPath(ctx, `a/l${SIDE}`))).toBe('dest');
      });
    });
  });

  describe('Given the first drawn side copy name is already taken', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the planted file is untouched and the side copy takes the next name', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const random = vi.spyOn(Math, 'random');
        for (let i = 0; i < 6; i += 1) random.mockReturnValueOnce(FIRST);
        random.mockReturnValue(LAST);
        const blob = await writeBlob(ctx, 'new\n');
        await ctx.fs.writeUtf8(workPath(ctx, 'a/f.stash.AAAAAA'), 'planted\n');

        // Act
        const result = await sut(ctx, [entryOf('a/f', blob, { skipWorktree: true })], []);

        // Assert
        expect(await readWork(ctx, 'a/f.stash.AAAAAA')).toBe('planted\n');
        expect(await readWork(ctx, `a/f${SIDE}`)).toBe('new\n');
        expect(result.movedAside).toEqual([{ path: 'a/f', to: `a/f${SIDE}` }]);
      });
    });
  });

  describe('Given core.sparseCheckout is on', () => {
    describe('When a changed skipped entry is checked out', () => {
      it('Then no side copy is made and nothing is reported', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tsparseCheckout = true\n');
        invalidateConfigCache(ctx);
        const blob = await writeBlob(ctx, 'new\n');

        // Act
        const result = await sut(ctx, [entryOf('a/f', blob, { skipWorktree: true })], []);

        // Assert
        expect(await readWork(ctx, 'a/f')).toBe('new\n');
        expect(await sideCopiesIn(ctx, 'a')).toEqual([]);
        expect(result.movedAside).toEqual([]);
      });
    });
  });

  describe('Given two changed skip-worktree entries', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then both pairs are reported in index order', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        vi.spyOn(Math, 'random').mockReturnValue(LAST);
        const blob = await writeBlob(ctx, 'new\n');

        // Act
        const result = await sut(
          ctx,
          [
            entryOf('a/f', blob, { skipWorktree: true }),
            entryOf('b/g', blob, { skipWorktree: true }),
          ],
          [],
        );

        // Assert
        expect(result.movedAside).toEqual([
          { path: 'a/f', to: `a/f${SIDE}` },
          { path: 'b/g', to: `b/g${SIDE}` },
        ]);
      });
    });
  });

  describe('Given a changed skipped entry whose path bytes are not UTF-8', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then nothing is written and no side copy is reported', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blob = await writeBlob(ctx, 'new\n');
        const lossy = {
          ...entryOf('d/\uFFFD', blob, { skipWorktree: true }),
          pathBytes: new Uint8Array([0x64, 0x2f, 0xff]),
        };

        // Act
        const result = await sut(ctx, [lossy], []);

        // Assert
        expect(result.movedAside).toEqual([]);
        expect(result.entries[0]?.flags.skipWorktree).toBe(false);
        expect(await sideCopiesIn(ctx, 'd')).toEqual([]);
      });
    });
  });

  describe('Given a probe of the written path that fails with another refusal', () => {
    describe('When the skipped changes are checked out', () => {
      it('Then the refusal propagates with its data', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blob = await writeBlob(ctx, 'new\n');
        const path = workPath(ctx, 'a/f');
        const refusal = new TsgitError({ code: 'PERMISSION_DENIED', path });
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p) => {
          const stat = await lstat(p);
          if (p === path) throw refusal;
          return stat;
        });
        if (ctx.fs.tryLstat !== undefined) {
          const tryLstat = ctx.fs.tryLstat.bind(ctx.fs);
          vi.spyOn(ctx.fs, 'tryLstat').mockImplementation(async (p) => {
            const stat = await tryLstat(p);
            if (stat !== undefined && p === path) throw refusal;
            return stat;
          });
        }
        let caught: unknown;

        // Act
        try {
          await sut(ctx, [entryOf('a/f', blob, { skipWorktree: true })], []);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect(caught instanceof TsgitError ? caught.data : undefined).toEqual({
          code: 'PERMISSION_DENIED',
          path,
        });
      });
    });
  });
});
