/** The walks of a work tree beside a tracked submodule whose path holds a byte that is not UTF-8. */
import { describe, expect, it } from 'vitest';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import {
  BEFORE_REMOVAL,
  status,
  statusForDirtyCheck,
} from '../../../../src/application/commands/status.js';
import { worktreeAdd, worktreeRemove } from '../../../../src/application/commands/worktree.js';
import { stage0Entry } from '../../../../src/application/primitives/internal/synthetic-index-entry.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import {
  escapedPathOf,
  indexPathOfEscaped,
} from '../../../../src/domain/git-index/index-path-key.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { FilePath } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { withoutRawBytes } from '../primitives/fixtures.js';
import { replaceIndexEntries, seedStash } from './raw-name-before-removal-fixtures.js';
import { SUBMODULE_AUTHOR as AUTHOR, withSubmodule, workPath } from './submodule-fixtures.js';

const RAW = 's\uDCE9' as FilePath;

/** A committed submodule at `s\uDCE9`, checked out unless told otherwise. */
const withRawGitlink = async (): Promise<Context> => {
  const { ctx } = await withSubmodule();
  const { entries } = await readIndex(ctx);
  const recorded = entries.find(({ mode }) => mode === FILE_MODE.GITLINK);
  if (recorded === undefined) throw new Error('expected a gitlink');
  const raw = {
    ...stage0Entry(RAW, recorded.id, FILE_MODE.GITLINK),
    ...indexPathOfEscaped(RAW),
  };
  await replaceIndexEntries(ctx, [...entries.filter((entry) => entry !== recorded), raw]);
  await commit(ctx, { message: 'raw', author: AUTHOR });
  await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, RAW));
  return ctx;
};

describe('Given a checked-out submodule whose path is not UTF-8 and an untracked file', () => {
  describe('When status runs', () => {
    it('Then it answers, with the file alone untracked', async () => {
      // Arrange
      const ctx = await withRawGitlink();
      await ctx.fs.writeUtf8(workPath(ctx, 'new'), 'new');
      const sut = status;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.untracked).toEqual(['new']);
    });
  });

  describe('When the whole tree is added', () => {
    it.each([
      { form: 'by pathspec', paths: ['.'], options: {} },
      { form: 'with all', paths: [], options: { all: true } },
    ])('Then the file is staged $form', async ({ paths, options }) => {
      // Arrange
      const ctx = await withRawGitlink();
      await ctx.fs.writeUtf8(workPath(ctx, 'new'), 'new');
      const sut = add;

      // Act
      const result = await sut(ctx, paths, options);

      // Assert
      expect(result.added).toEqual(['new']);
      expect(result.removed).toEqual([]);
      expect((await readIndex(ctx)).entries.map(escapedPathOf)).toContain(RAW);
    });
  });
});

describe('Given a tracked submodule whose path is not UTF-8, on a file system that cannot hold it', () => {
  describe('When the whole tree is added', () => {
    it('Then its entry goes, as for any path no longer there', async () => {
      // Arrange
      const ctx = await withRawGitlink();
      const sut = add;

      // Act
      const result = await sut(withoutRawBytes(ctx), ['.']);

      // Assert
      expect(result.removed).toEqual(['s\uFFFD']);
    });
  });
});

describe('Given a tracked file whose name is not UTF-8, which an ignore pattern covers', () => {
  describe.each([
    { state: 'still on disk', present: true, removed: [] },
    { state: 'gone from disk', present: false, removed: ['d/f\uFFFD'] },
  ])('When the whole tree is added, the file being $state', ({ present, removed }) => {
    it('Then its entry goes only with the file', async () => {
      // Arrange
      const ctx = await seedStash(['b', 'f\uDCE9'], 'f\uDCE9\n');
      if (present) await ctx.fs.writeUtf8(workPath(ctx, 'd/f\uDCE9'), 'tracked');
      const sut = add;

      // Act
      const result = await sut(ctx, ['.']);

      // Assert
      expect(result.removed).toEqual(removed);
      const tracked = (await readIndex(ctx)).entries.map(escapedPathOf);
      expect(tracked.includes('d/f\uDCE9' as FilePath)).toBe(present);
    });
  });
});

describe('Given a directory really named with U+FFFD beside a tracked submodule that decodes to it', () => {
  describe('When the status that lets a checkout be removed runs', () => {
    it('Then what the directory holds is listed as untracked', async () => {
      // Arrange
      const ctx = await withRawGitlink();
      await ctx.fs.writeUtf8(workPath(ctx, 's\uFFFD/p'), 'precious');
      const sut = statusForDirtyCheck;

      // Act
      const result = await sut(ctx, BEFORE_REMOVAL);

      // Assert
      expect(result.untracked).toContain('s\uFFFD/p');
    });
  });

  describe('When worktree.remove runs, unforced', () => {
    it('Then what the directory holds counts as untracked content', async () => {
      // Arrange
      const ctx = await withRawGitlink();
      const { path } = await worktreeAdd(ctx, { path: 'w', detach: true });
      await ctx.fs.writeUtf8(`${path}/s\uFFFD/p`, 'precious');
      const sut = worktreeRemove;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, 'w');
      } catch (error) {
        caught = error;
      }

      // Assert
      expect((caught as TsgitError).data.code).toBe('WORKTREE_DIRTY');
      expect(await ctx.fs.readUtf8(`${path}/s\uFFFD/p`)).toBe('precious');
    });
  });
});
