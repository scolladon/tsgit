import { afterEach, describe, expect, it, vi } from 'vitest';
import { add } from '../../../../../src/application/commands/add.js';
import {
  assertGitmodulesStaged,
  stagedGitmodules,
} from '../../../../../src/application/commands/internal/gitmodules-file.js';
import { readBlob } from '../../../../../src/application/primitives/read-blob.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { updateConfigEntries } from '../../../../../src/application/primitives/update-config.js';
import { unsupportedOperation } from '../../../../../src/domain/error.js';
import type { GitIndex, IndexEntry } from '../../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { withExecutableWorkFile } from '../../../support/executable-work-file.js';
import { refusalOf } from '../../config-lock-fixtures.js';
import { asBareContext } from '../fixtures.js';
import { withSubmodule, workPath } from '../submodule-fixtures.js';

const TEXT = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n';
const NOT_STAGED = { code: 'GITMODULES_NOT_STAGED' };

interface Staged {
  readonly ctx: Context;
  readonly index: GitIndex;
}

/** `.gitmodules` and `k` staged with the bytes of the working tree. */
const stagedWith = async (text = TEXT): Promise<Staged> => {
  const { ctx } = await withSubmodule();
  await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), text);
  await add(ctx, ['.gitmodules', 'k']);
  return { ctx, index: await readIndex(ctx) };
};

const mapGitmodules = (index: GitIndex, change: (entry: IndexEntry) => IndexEntry): GitIndex => ({
  ...index,
  entries: index.entries.map((entry) => (entry.path === '.gitmodules' ? change(entry) : entry)),
});

const edit = async ({ ctx, index }: Staged): Promise<Staged> => {
  await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), `${TEXT}# edited\n`);
  return { ctx, index };
};

const linkOver = async ({ ctx, index }: Staged): Promise<Staged> => {
  await ctx.fs.writeUtf8(workPath(ctx, 'held'), TEXT);
  await ctx.fs.rm(workPath(ctx, '.gitmodules'));
  await ctx.fs.symlink('held', workPath(ctx, '.gitmodules'));
  return { ctx, index };
};

const directoryInPlace = async ({ ctx, index }: Staged): Promise<Staged> => {
  await ctx.fs.rm(workPath(ctx, '.gitmodules'));
  await ctx.fs.mkdir(workPath(ctx, '.gitmodules'));
  return { ctx, index };
};

const intentToAdd = async ({ ctx, index }: Staged): Promise<Staged> => ({
  ctx,
  index: mapGitmodules(index, (entry) => ({
    ...entry,
    fileSize: 0,
    flags: { ...entry.flags, intentToAdd: true },
  })),
});

const rewrite = async ({ ctx, index }: Staged): Promise<Staged> => {
  await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), TEXT);
  return { ctx, index };
};

const executable = async (staged: Staged): Promise<Staged> => {
  withExecutableWorkFile(staged.ctx, '.gitmodules');
  return staged;
};

const removed = async ({ ctx, index }: Staged): Promise<Staged> => {
  await ctx.fs.rm(workPath(ctx, '.gitmodules'));
  return { ctx, index };
};

/** Only `k` is left at stage 0, and its working file differs. */
const unlisted = async ({ ctx, index }: Staged): Promise<Staged> => {
  await ctx.fs.writeUtf8(workPath(ctx, 'k'), 'edited\n');
  const entries = index.entries.filter((entry) => entry.path !== '.gitmodules');
  return { ctx, index: { ...index, entries } };
};

const unmergedOnly = async (staged: Staged): Promise<Staged> => {
  const { ctx, index } = await edit(staged);
  return {
    ctx,
    index: mapGitmodules(index, (entry) => ({ ...entry, flags: { ...entry.flags, stage: 2 } })),
  };
};

const editedUnderSkipWorktree = async (staged: Staged): Promise<Staged> => {
  const { ctx, index } = await edit(staged);
  return {
    ctx,
    index: mapGitmodules(index, (entry) => ({
      ...entry,
      flags: { ...entry.flags, skipWorktree: true },
    })),
  };
};

const entryOf = ({ index }: Staged): IndexEntry =>
  index.entries.find((entry) => entry.path === '.gitmodules') as IndexEntry;

const setCore = (ctx: Context, key: string, value: string): Promise<void> =>
  updateConfigEntries(ctx, [{ section: 'core', key, value }]);

const contentOf = async (ctx: Context, entry: IndexEntry): Promise<string> =>
  new TextDecoder().decode((await readBlob(ctx, entry.id)).content);

const CRLF_TEXT = TEXT.replaceAll('\n', '\r\n');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('internal/gitmodules-file', () => {
  describe.each([
    { given: 'an edited .gitmodules', arrange: edit },
    { given: 'a link over the staged .gitmodules', arrange: linkOver },
    { given: 'a directory in place of the tracked .gitmodules', arrange: directoryInPlace },
    { given: 'an intent-to-add entry for .gitmodules', arrange: intentToAdd },
  ])('Given $given', ({ arrange }) => {
    describe('When assertGitmodulesStaged runs', () => {
      it('Then it refuses with GITMODULES_NOT_STAGED', async () => {
        // Arrange
        const { ctx, index } = await arrange(await stagedWith());
        const sut = assertGitmodulesStaged;

        // Act
        const result = await refusalOf(sut(ctx, index));

        // Assert
        expect(result).toEqual(NOT_STAGED);
      });
    });
  });

  describe.each([
    { given: 'the same bytes written again', arrange: rewrite },
    { given: 'a mode that differs alone', arrange: executable },
    { given: 'no .gitmodules on disk', arrange: removed },
    { given: 'an edited .gitmodules flagged skip-worktree', arrange: editedUnderSkipWorktree },
    { given: 'no .gitmodules in the index', arrange: unlisted },
    { given: 'an edited .gitmodules the index holds unmerged', arrange: unmergedOnly },
  ])('Given $given', ({ arrange }) => {
    describe('When assertGitmodulesStaged runs', () => {
      it('Then it resolves', async () => {
        // Arrange
        const { ctx, index } = await arrange(await stagedWith());
        const sut = assertGitmodulesStaged;

        // Act
        const result = await sut(ctx, index);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

const openingWith = (ctx: Context, fault: Error): Context => ({
  ...ctx,
  fs: Object.assign(Object.create(ctx.fs), {
    openWithNoFollow: async () => {
      throw fault;
    },
  }),
});

describe('internal/gitmodules-file stagedGitmodules', () => {
  describe('Given an executable .gitmodules and no previous entry', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then the entry is executable', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        withExecutableWorkFile(ctx, '.gitmodules');
        const sut = stagedGitmodules;

        // Act
        const result = await sut(ctx, undefined);

        // Assert
        expect(result.mode).toBe(FILE_MODE.EXECUTABLE);
        expect(result.path).toBe('.gitmodules');
        expect(await contentOf(ctx, result)).toBe(TEXT);
      });
    });
  });

  describe('Given core.fileMode = false and an executable previous entry over a plain file', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then the entry stays executable', async () => {
        // Arrange
        const staged = await stagedWith();
        await setCore(staged.ctx, 'filemode', 'false');
        const previous = { ...entryOf(staged), mode: FILE_MODE.EXECUTABLE };
        const sut = stagedGitmodules;

        // Act
        const result = await sut(staged.ctx, previous);

        // Assert
        expect(result.mode).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given core.fileMode = false and no previous entry over an executable file', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then the entry is a plain file', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        await setCore(ctx, 'filemode', 'false');
        withExecutableWorkFile(ctx, '.gitmodules');
        const sut = stagedGitmodules;

        // Act
        const result = await sut(ctx, undefined);

        // Assert
        expect(result.mode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe.each([
    { given: 'CRLF bytes under core.autocrlf = input', indexed: TEXT, expected: TEXT },
    { given: 'CRLF bytes the previous entry holds too', indexed: CRLF_TEXT, expected: CRLF_TEXT },
  ])('Given $given', ({ indexed, expected }) => {
    describe('When stagedGitmodules runs', () => {
      it('Then the blob holds the line ends git stages', async () => {
        // Arrange
        const staged = await stagedWith(indexed);
        await setCore(staged.ctx, 'autocrlf', 'input');
        await staged.ctx.fs.writeUtf8(workPath(staged.ctx, '.gitmodules'), CRLF_TEXT);
        const sut = stagedGitmodules;

        // Act
        const result = await sut(staged.ctx, entryOf(staged));

        // Assert
        expect(await contentOf(staged.ctx, result)).toBe(expected);
      });
    });
  });

  describe('Given CRLF bytes under core.autocrlf = input and core.safecrlf = true', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it refuses with EOL_ROUND_TRIP_UNSAFE', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        await setCore(ctx, 'autocrlf', 'input');
        await setCore(ctx, 'safecrlf', 'true');
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), CRLF_TEXT);
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(sut(ctx, undefined));

        // Assert
        expect(result).toEqual({
          code: 'EOL_ROUND_TRIP_UNSAFE',
          path: '.gitmodules',
          loss: 'crlf-to-lf',
          crlf: 3,
          loneLf: 0,
        });
      });
    });
  });

  describe('Given a filter section with a value that is no boolean', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it refuses the value, attributes naming the filter or not', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        await updateConfigEntries(ctx, [
          { section: 'filter', subsection: 'x', key: 'required', value: 'zz' },
        ]);
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(sut(ctx, undefined));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'filter.x.required',
          source: expect.any(String),
          value: 'zz',
        });
      });
    });
  });

  describe('Given a repository without a work tree', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it refuses with WORK_TREE_REQUIRED naming the work tree operation', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(sut(asBareContext(ctx), undefined));

        // Assert
        expect(result).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'workingTree' });
      });
    });
  });

  describe('Given no .gitmodules on disk', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it refuses with FILE_NOT_FOUND', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(sut(ctx, undefined));

        // Assert
        expect(result).toEqual({ code: 'FILE_NOT_FOUND', path: '.gitmodules' });
      });
    });
  });

  describe('Given a link at .gitmodules', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then the index refuses the path', async () => {
        // Arrange
        const { ctx } = await linkOver(await stagedWith());
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(sut(ctx, undefined));

        // Assert
        expect(result).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.gitmodules' must not be a symlink",
        });
      });
    });
  });

  describe('Given a link put at .gitmodules after its stat was read', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it refuses the link and stores nothing of its target', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        const file = workPath(ctx, '.gitmodules');
        const seen = await ctx.fs.lstat(file);
        await linkOver({ ctx, index: await readIndex(ctx) });
        const swapped: Context = {
          ...ctx,
          fs: Object.assign(Object.create(ctx.fs), {
            tryLstat: async (path: string) => (path === file ? seen : ctx.fs.lstat(path)),
          }),
        };
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(() => sut(swapped, undefined));

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: file });
      });
    });
  });

  describe('Given a file system that cannot open without following links', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it reads the file plainly', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        const withoutOpen = openingWith(ctx, unsupportedOperation('openWithNoFollow', 'no links'));
        const sut = stagedGitmodules;

        // Act
        const result = await sut(withoutOpen, undefined);

        // Assert
        const blob = await readBlob(ctx, result.id);
        expect(new TextDecoder().decode(blob.content)).toBe(TEXT);
      });
    });
  });

  describe('Given an open that fails for want of descriptors', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it throws the fault as the file system reports it', async () => {
        // Arrange
        const { ctx } = await stagedWith();
        const fault = unsupportedOperation('filesystem', 'too many open files');
        const sut = stagedGitmodules;

        // Act
        const result = await refusalOf(() => sut(openingWith(ctx, fault), undefined));

        // Assert
        expect(result).toEqual(fault.data);
      });
    });
  });

  describe('Given a previous entry with the skip-worktree flag', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then the flags of the answer are clear', async () => {
        // Arrange
        const staged = await stagedWith();
        const entry = entryOf(staged);
        const previous = { ...entry, flags: { ...entry.flags, skipWorktree: true } };
        const sut = stagedGitmodules;

        // Act
        const result = await sut(staged.ctx, previous);

        // Assert
        expect(result.flags).toEqual({
          assumeValid: false,
          stage: 0,
          skipWorktree: false,
          intentToAdd: false,
        });
      });
    });
  });
});
