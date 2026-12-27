import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import { indexEntryFromStat } from '../../../../../src/application/primitives/internal/index-entry-from-stat.js';
import type { IndexMtime } from '../../../../../src/application/primitives/internal/is-entry-stat-clean.js';
import {
  type ClashScope,
  classifyOccupant,
  createIgnoredProbe,
  holdsSurvivor,
  type IgnoredProbe,
  type TrackedLookup,
} from '../../../../../src/application/primitives/internal/occupant-clash.js';
import { serializeAndHash } from '../../../../../src/application/primitives/internal/serialize-and-hash.js';
import { createLeadingPathScanner } from '../../../../../src/application/primitives/internal/symlinked-leading-path.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FileMode } from '../../../../../src/domain/objects/index.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../../src/ports/context.js';

const path = (s: string): FilePath => s as FilePath;
const BYTES = new Uint8Array([1]);

interface ScopeOptions {
  readonly removed?: ReadonlyArray<string>;
  readonly ignored?: ReadonlyArray<string>;
  // Ignored the way a directory-only pattern (`build/`) is: for a directory, never for a file.
  readonly ignoredAsDirectory?: ReadonlyArray<string>;
  readonly tracked?: TrackedLookup;
}

const scopeOf = (ctx: Context, options: ScopeOptions = {}): ClashScope => {
  const workdir = ctx.layout.workDir ?? '';
  const ignored = new Set((options.ignored ?? []).map((p) => `${workdir}/${p}`));
  const ignoredDirectories = new Set(
    (options.ignoredAsDirectory ?? []).map((p) => `${workdir}/${p}`),
  );
  const isIgnoredPath: IgnoredProbe = async (abs, isDirectory) =>
    ignored.has(abs) || (isDirectory && ignoredDirectories.has(abs));
  return {
    workdir,
    removed: new Set((options.removed ?? []).map((p) => `${workdir}/${p}`)),
    isIgnoredPath,
    scanner: createLeadingPathScanner(ctx),
    holdsTrackedRaw: async () => false,
    tracked: options.tracked ?? (async () => undefined),
  };
};

const realScopeOf = (ctx: Context): ClashScope => ({
  ...scopeOf(ctx),
  isIgnoredPath: createIgnoredProbe(ctx),
});

const classify = (
  ctx: Context,
  target: string,
  scope: ClashScope,
  mode: FileMode = FILE_MODE.REGULAR,
) => classifyOccupant(ctx, { kind: 'add', path: path(target), mode }, scope);

const classifyChange = (
  ctx: Context,
  kind: 'update' | 'delete',
  target: string,
  scope: ClashScope,
) => classifyOccupant(ctx, { kind, path: path(target) }, scope);

const LOCAL_AT = (target: string) => ({
  kind: 'clash',
  clash: { class: 'local-changes', path: target },
});

describe('classifyOccupant', () => {
  describe('Given a regular file where the added path leading directory is due', () => {
    describe('When the file is neither removed nor ignored', () => {
      it('Then it is untracked at the file component', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);

        // Act
        const result = await classify(ctx, 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'd' } });
      });
    });

    describe('When the changeset removes the file', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);

        // Act
        const result = await classify(ctx, 'd/x', scopeOf(ctx, { removed: ['d'] }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the ignore rules cover the file', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);

        // Act
        const result = await classify(ctx, 'd/x', scopeOf(ctx, { ignored: ['d'] }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a symlink where the added path leading directory is due', () => {
    describe('When the symlink is neither removed nor ignored', () => {
      it('Then it is untracked at the symlink component', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/l`);

        // Act
        const result = await classify(ctx, 'l/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'l' } });
      });
    });
  });

  describe('Given a directory at the added path', () => {
    describe('When it holds an untracked file', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/d`);
        await ctx.fs.write(`${ctx.layout.workDir}/d/u`, BYTES);

        // Act
        const result = await classify(ctx, 'd', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'd' } });
      });
    });

    describe('When it holds ignored files only', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/d`);
        await ctx.fs.write(`${ctx.layout.workDir}/d/u`, BYTES);

        // Act
        const result = await classify(ctx, 'd', scopeOf(ctx, { ignored: ['d/u'] }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a directory holding an untracked file at the path a gitlink is added to', () => {
    describe('When it is classified', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);
        await ctx.fs.write(`${ctx.layout.workDir}/sub/keep.txt`, BYTES);

        // Act
        const result = await classify(ctx, 'sub', scopeOf(ctx), FILE_MODE.GITLINK);

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given an empty directory at the path a gitlink is added to', () => {
    describe('When it is classified', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);

        // Act
        const result = await classify(ctx, 'sub', scopeOf(ctx), FILE_MODE.GITLINK);

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a regular file at the path a gitlink is added to', () => {
    describe('When it is classified', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/sub`, BYTES);

        // Act
        const result = await classify(ctx, 'sub', scopeOf(ctx), FILE_MODE.GITLINK);

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'sub' } });
      });
    });
  });

  describe('Given a symlink to a directory at the path a gitlink is added to', () => {
    describe('When it is classified', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/real`);
        await ctx.fs.symlink('real', `${ctx.layout.workDir}/sub`);

        // Act
        const result = await classify(ctx, 'sub', scopeOf(ctx), FILE_MODE.GITLINK);

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'sub' } });
      });
    });
  });

  describe('Given a directory holding an untracked file at the path a regular file is added to', () => {
    describe('When it is classified', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);
        await ctx.fs.write(`${ctx.layout.workDir}/sub/keep.txt`, BYTES);

        // Act
        const result = await classify(ctx, 'sub', scopeOf(ctx), FILE_MODE.REGULAR);

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'sub' } });
      });
    });
  });

  describe('Given a regular file where the leading directory of an added gitlink is due', () => {
    describe('When it is classified', () => {
      it('Then the file is untracked at its own path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);

        // Act
        const result = await classify(ctx, 'd/s', scopeOf(ctx), FILE_MODE.GITLINK);

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'd' } });
      });
    });
  });

  describe('Given a file at the added path', () => {
    describe('When the ignore rules do not cover it', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/f`, BYTES);

        // Act
        const result = await classify(ctx, 'f', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'f' } });
      });
    });

    describe('When the ignore rules cover it', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/f`, BYTES);

        // Act
        const result = await classify(ctx, 'f', scopeOf(ctx, { ignored: ['f'] }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a file at the added path named like a directory-only ignore pattern', () => {
    describe('When the ignore rules cover directories of that name only', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/build`, BYTES);

        // Act
        const result = await classify(
          ctx,
          'build',
          scopeOf(ctx, { ignoredAsDirectory: ['build'] }),
        );

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'build' } });
      });
    });
  });

  describe('Given a symlink at the added path', () => {
    describe('When the ignore rules cover it', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/l`);

        // Act
        const result = await classify(ctx, 'l', scopeOf(ctx, { ignored: ['l'] }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the ignore rules do not cover it', () => {
      it('Then it is untracked at the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/l`);

        // Act
        const result = await classify(ctx, 'l', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'l' } });
      });
    });
  });

  describe('Given nothing at the added path', () => {
    describe('When it is classified', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await classify(ctx, 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a regular file where the updated path leading directory is due', () => {
    describe('When the entry is updated', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'update', 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT('d/x'));
      });
    });
  });

  describe('Given a regular file where the deleted path leading directory is due', () => {
    describe('When the entry is deleted', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'delete', 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT('d/x'));
      });
    });
  });

  describe('Given a dangling symlink where the updated path leading directory is due', () => {
    describe('When the entry is updated', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/d`);

        // Act
        const result = await classifyChange(ctx, 'update', 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe.each(['update', 'delete'] as const)(
    'Given a symlink to a directory holding the %s path',
    (kind) => {
      describe('When the entry is classified', () => {
        it('Then it is a local change at the entry path', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.mkdir(`${ctx.layout.workDir}/held`);
          await ctx.fs.write(`${ctx.layout.workDir}/held/x`, BYTES);
          await ctx.fs.symlink('held', `${ctx.layout.workDir}/d`);

          // Act
          const result = await classifyChange(ctx, kind, 'd/x', scopeOf(ctx));

          // Assert
          expect(result).toEqual(LOCAL_AT('d/x'));
        });
      });
    },
  );

  describe('Given a symlink to a directory that lacks the updated path', () => {
    describe('When the entry is updated', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/held`);
        await ctx.fs.symlink('held', `${ctx.layout.workDir}/d`);

        // Act
        const result = await classifyChange(ctx, 'update', 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a directory at an updated path', () => {
    describe('When the entry is updated', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.write(`${ctx.layout.workDir}/f/u`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'update', 'f', scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT('f'));
      });
    });
  });

  describe('Given an empty directory at a deleted path', () => {
    describe('When the entry is deleted', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);

        // Act
        const result = await classifyChange(ctx, 'delete', 'f', scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT('f'));
      });
    });
  });

  describe('Given a directory of ignored files at a deleted path', () => {
    describe('When the entry is deleted', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.write(`${ctx.layout.workDir}/f/u`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'delete', 'f', scopeOf(ctx, { ignored: ['f/u'] }));

        // Assert
        expect(result).toEqual(LOCAL_AT('f'));
      });
    });
  });

  describe('Given a directory holding an untracked file at a deleted path', () => {
    describe('When the entry is deleted', () => {
      it('Then it is untracked at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.write(`${ctx.layout.workDir}/f/u`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'delete', 'f', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'f' } });
      });
    });
  });

  describe('Given a regular file at an updated path', () => {
    describe('When the entry is updated', () => {
      it('Then its content is left to the caller', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/f`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'update', 'f', scopeOf(ctx));

        // Assert
        expect(result).toEqual({
          kind: 'compare-content',
          stat: expect.objectContaining({ isFile: true }),
        });
      });
    });
  });

  describe('Given a regular file at a deleted path', () => {
    describe('When the entry is deleted', () => {
      it('Then its content is left to the caller', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/f`, BYTES);

        // Act
        const result = await classifyChange(ctx, 'delete', 'f', scopeOf(ctx));

        // Assert
        expect(result).toEqual({
          kind: 'compare-content',
          stat: expect.objectContaining({ isFile: true }),
        });
      });
    });
  });

  describe('Given nothing at an updated path', () => {
    describe('When the entry is updated', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await classifyChange(ctx, 'update', 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a symlink to a directory whose beyond-link probe fails for another reason', () => {
    describe('When the entry is updated', () => {
      it('Then the refusal propagates', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/held`);
        await ctx.fs.symlink('held', `${ctx.layout.workDir}/d`);
        const refusal = new TsgitError({ code: 'PERMISSION_DENIED', path: 'd/x' });
        const failing: Context = {
          ...ctx,
          fs: { ...ctx.fs, tryLstat: async () => Promise.reject(refusal) } as Context['fs'],
        };

        // Act
        const caught = await classifyChange(failing, 'update', 'd/x', scopeOf(ctx)).catch(
          (err: unknown) => err,
        );

        // Assert
        expect(caught).toBe(refusal);
      });
    });
  });

  describe('Given a regular file where the updated path leading directory is due on an adapter whose probe reads a miss beneath a file as absent', () => {
    describe('When the entry is updated', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/d`, BYTES);
        const absentBeneathFile: Context = {
          ...ctx,
          fs: { ...ctx.fs, tryLstat: async () => undefined } as Context['fs'],
        };

        // Act
        const result = await classifyChange(absentBeneathFile, 'update', 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT('d/x'));
      });
    });
  });

  describe('Given a symlink to a regular file where the updated path leading directory is due', () => {
    describe.each(['update', 'delete'] as const)('When the entry is %s-classified', (kind) => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/held`, BYTES);
        await ctx.fs.symlink('held', `${ctx.layout.workDir}/d`);

        // Act
        const result = await classifyChange(ctx, kind, 'd/x', scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT('d/x'));
      });
    });
  });

  describe('Given a path reached through a symlinked directory', () => {
    const CONTENT = new TextEncoder().encode('v1\n');
    const INDEX_WRITTEN_AFTER_ENTRY: IndexMtime = { seconds: 4_000_000_000, nanoseconds: 0 };
    const REACHED = 'd/x';

    const blobIdOf = async (ctx: Context, bytes: Uint8Array): Promise<ObjectId> =>
      (await serializeAndHash(ctx, { type: 'blob', id: '' as ObjectId, content: bytes })).id;

    const arrangeTracked = async (
      ctx: Context,
      options: { readonly indexMtime: IndexMtime; readonly cachedFrom?: Uint8Array },
    ): Promise<TrackedLookup> => {
      const workdir = ctx.layout.workDir ?? '';
      await ctx.fs.mkdir(`${workdir}/held`);
      await ctx.fs.write(`${workdir}/held/x`, options.cachedFrom ?? CONTENT);
      const stat = await ctx.fs.lstat(`${workdir}/held/x`);
      const id = await blobIdOf(ctx, CONTENT);
      const entry = indexEntryFromStat(stat, FILE_MODE.REGULAR, id, path(REACHED));
      await ctx.fs.symlink('held', `${workdir}/d`);
      return async () => ({ entry, indexMtime: options.indexMtime });
    };

    describe('When the reached file still matches the cached stat', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const tracked = await arrangeTracked(ctx, { indexMtime: INDEX_WRITTEN_AFTER_ENTRY });

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the reached file differs from the cached stat', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const tracked = await arrangeTracked(ctx, { indexMtime: INDEX_WRITTEN_AFTER_ENTRY });
        await ctx.fs.write(`${ctx.layout.workDir}/held/x`, new Uint8Array([1, 2, 3, 4, 5]));

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual(LOCAL_AT(REACHED));
      });
    });

    describe('When the stat matches, the entry is not racy and the reached content differs at the same size', () => {
      it('Then it is clear, the cached stat settling it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sameSize = new TextEncoder().encode('v2\n');
        const tracked = await arrangeTracked(ctx, {
          indexMtime: INDEX_WRITTEN_AFTER_ENTRY,
          cachedFrom: sameSize,
        });

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When core.trustCtime is false and the entry ctime moved by a second', () => {
      it('Then it is clear, the cached stat settling it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        // The stat is recorded from the rewritten bytes, so no later write can cross a second.
        const lookup = await arrangeTracked(ctx, {
          indexMtime: INDEX_WRITTEN_AFTER_ENTRY,
          cachedFrom: new TextEncoder().encode('v2\n'),
        });
        const tracked: TrackedLookup = async (target) => {
          const found = await lookup(target);
          if (found === undefined) return undefined;
          const { entry } = found;
          return { ...found, entry: { ...entry, ctimeSeconds: entry.ctimeSeconds + 1 } };
        };
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\ttrustCtime = false\n');
        invalidateConfigCache(ctx);

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the entry is racy and the reached content equals the index blob', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const racy: IndexMtime = { seconds: 1, nanoseconds: 0 };
        const tracked = await arrangeTracked(ctx, { indexMtime: racy });

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the entry is racy and the reached content differs at the same size', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const racy: IndexMtime = { seconds: 1, nanoseconds: 0 };
        const sameSize = new TextEncoder().encode('v2\n');
        const tracked = await arrangeTracked(ctx, { indexMtime: racy, cachedFrom: sameSize });

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual(LOCAL_AT(REACHED));
      });
    });

    describe('When the entry is racy and the reached content differs only by an eol conversion its attributes apply', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const racy: IndexMtime = { seconds: 1, nanoseconds: 0 };
        const crlf = new TextEncoder().encode('v1\r\n');
        const tracked = await arrangeTracked(ctx, { indexMtime: racy, cachedFrom: crlf });
        await ctx.fs.write(
          `${ctx.layout.workDir}/.gitattributes`,
          new TextEncoder().encode('d/x text eol=crlf\n'),
        );

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the stat matches and the entry is not racy but the cached mode differs from the reached file mode', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const lookup = await arrangeTracked(ctx, { indexMtime: INDEX_WRITTEN_AFTER_ENTRY });
        const tracked: TrackedLookup = async (target) => {
          const found = await lookup(target);
          if (found === undefined) return undefined;
          return { ...found, entry: { ...found.entry, mode: FILE_MODE.EXECUTABLE } };
        };

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual(LOCAL_AT(REACHED));
      });
    });

    describe('When the stat matches and the cached mode differs from the reached file mode only by the exec bit, with core.filemode = false', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tfileMode = false\n');
        invalidateConfigCache(ctx);
        const lookup = await arrangeTracked(ctx, { indexMtime: INDEX_WRITTEN_AFTER_ENTRY });
        const tracked: TrackedLookup = async (target) => {
          const found = await lookup(target);
          if (found === undefined) return undefined;
          return { ...found, entry: { ...found.entry, mode: FILE_MODE.EXECUTABLE } };
        };

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });

    describe('When the entry is assume-unchanged and the reached file differs from the cached stat', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const lookup = await arrangeTracked(ctx, { indexMtime: INDEX_WRITTEN_AFTER_ENTRY });
        const tracked: TrackedLookup = async (target) => {
          const found = await lookup(target);
          if (found === undefined) return undefined;
          const flags = { ...found.entry.flags, assumeValid: true };
          return { ...found, entry: { ...found.entry, flags } };
        };
        await ctx.fs.write(`${ctx.layout.workDir}/held/x`, new Uint8Array([1, 2, 3, 4, 5]));

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx, { tracked }));

        // Assert
        expect(result).toEqual(LOCAL_AT(REACHED));
      });
    });

    describe('When the index holds no entry for the path', () => {
      it('Then it is a local change at the entry path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await arrangeTracked(ctx, { indexMtime: INDEX_WRITTEN_AFTER_ENTRY });

        // Act
        const result = await classifyChange(ctx, 'update', REACHED, scopeOf(ctx));

        // Assert
        expect(result).toEqual(LOCAL_AT(REACHED));
      });
    });
  });
});

describe('classifyOccupant beneath a directory the rules exclude', () => {
  describe('Given an untracked file beneath a directory the rules exclude', () => {
    describe('When classifying an added path beneath it', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'ab/\n');
        await ctx.fs.write(`${ctx.layout.workDir}/ab/c`, BYTES);
        invalidateConfigCache(ctx);

        // Act
        const result = await classify(ctx, 'ab/c', realScopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given an untracked file and no rule excluding its directory', () => {
    describe('When classifying an added path beneath it', () => {
      it('Then it is untracked at that path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/ab/c`, BYTES);
        invalidateConfigCache(ctx);

        // Act
        const result = await classify(ctx, 'ab/c', realScopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'ab/c' } });
      });
    });
  });

  describe('Given a directory holding files beneath an excluded directory rule', () => {
    describe('When asking whether the directory holds a survivor', () => {
      it('Then no file survives', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'ab/\n');
        await ctx.fs.write(`${ctx.layout.workDir}/ab/c`, BYTES);
        await ctx.fs.write(`${ctx.layout.workDir}/ab/sub/d`, BYTES);
        invalidateConfigCache(ctx);

        // Act
        const result = await holdsSurvivor(ctx, `${ctx.layout.workDir}/ab`, realScopeOf(ctx));

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe.each([
    ['file', 'd/f\uDCE9'],
    ['directory', 'd/f\uDCE9/x'],
  ])(
    'Given a directory holding a %s whose name holds a byte that is not UTF-8',
    (_label, seeded) => {
      describe.each([
        ['the changeset deletes the path that reads as that name', { removed: ['d/f\uFFFD'] }],
        ['the ignore rules cover the path that reads as that name', { ignored: ['d/f\uFFFD'] }],
      ])('When %s', (_when, options) => {
        it('Then the directory holds a survivor', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.write(`${ctx.layout.workDir}/${seeded}`, BYTES);
          const sut = holdsSurvivor;

          // Act
          const result = await sut(ctx, `${ctx.layout.workDir}/d`, scopeOf(ctx, options));

          // Assert
          expect(result).toBe(true);
        });
      });
    },
  );

  describe('Given an ignored directory holding a file whose name holds a byte that is not UTF-8', () => {
    describe('When asking whether the directory holds a survivor', () => {
      it('Then nothing survives, and no rule was asked about that name', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const directory = `${ctx.layout.workDir}/d`;
        await ctx.fs.write(`${directory}/f\uDCE9`, BYTES);
        const asked: string[] = [];
        const isIgnoredPath = async (path: string) => {
          asked.push(path);
          return path === directory;
        };
        const sut = holdsSurvivor;

        // Act
        const result = await sut(ctx, directory, { ...scopeOf(ctx, {}), isIgnoredPath });

        // Assert
        expect(result).toBe(false);
        expect(asked).toStrictEqual([directory]);
      });
    });
  });

  describe('Given a directory holding files and no rule', () => {
    describe('When asking whether the directory holds a survivor', () => {
      it('Then a file survives', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/ab/c`, BYTES);
        await ctx.fs.write(`${ctx.layout.workDir}/ab/sub/d`, BYTES);
        invalidateConfigCache(ctx);

        // Act
        const result = await holdsSurvivor(ctx, `${ctx.layout.workDir}/ab`, realScopeOf(ctx));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a file standing where a leading directory is due under an excluded directory', () => {
    describe('When classifying a path beneath it', () => {
      it('Then it is clear', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'x/\n');
        await ctx.fs.write(`${ctx.layout.workDir}/x/ab`, BYTES);
        invalidateConfigCache(ctx);

        // Act
        const result = await classify(ctx, 'x/ab/c', realScopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clear' });
      });
    });
  });

  describe('Given a file standing where a leading directory is due and no ignore rule', () => {
    describe('When classifying a path beneath it', () => {
      it('Then it is untracked at the file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(`${ctx.layout.workDir}/x/ab`, BYTES);
        invalidateConfigCache(ctx);

        // Act
        const result = await classify(ctx, 'x/ab/c', realScopeOf(ctx));

        // Assert
        expect(result).toEqual({ kind: 'clash', clash: { class: 'untracked', path: 'x/ab' } });
      });
    });
  });
});
