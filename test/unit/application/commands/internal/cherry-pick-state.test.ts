import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  clearCherryPickHead,
  conflictMergeMsg,
  conflictsHint,
  readCherryPickHead,
  writeCherryPickHead,
} from '../../../../../src/application/commands/internal/cherry-pick-state.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';

// Object verification is updateRef's concern; these suites pin the state layout with ids no store holds.
vi.mock(
  '../../../../../src/application/primitives/internal/ref-target.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../../src/application/primitives/internal/ref-target.js')
    >()),
    assertRefTargetValid: async () => undefined,
  }),
);

const OID = 'a'.repeat(40) as ObjectId;
const headPath = (ctx: ReturnType<typeof createMemoryContext>): string =>
  `${ctx.layout.gitDir}/CHERRY_PICK_HEAD`;

describe('cherry-pick-state', () => {
  describe('Given writeCherryPickHead', () => {
    describe('When a picked commit id is written', () => {
      it('Then the file holds the oid plus a trailing LF', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeCherryPickHead(ctx, OID);

        // Assert
        expect(await ctx.fs.readUtf8(headPath(ctx))).toBe(`${OID}\n`);
      });
    });
  });

  describe('Given readCherryPickHead', () => {
    describe('When CHERRY_PICK_HEAD exists', () => {
      it('Then returns the recorded oid', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await writeCherryPickHead(ctx, OID);

        // Act
        const result = await readCherryPickHead(ctx);

        // Assert
        expect(result).toBe(OID);
      });
    });

    describe('When CHERRY_PICK_HEAD is absent', () => {
      it('Then returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await readCherryPickHead(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When CHERRY_PICK_HEAD is empty', () => {
      it('Then returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(headPath(ctx), '\n');

        // Act
        const result = await readCherryPickHead(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When CHERRY_PICK_HEAD is corrupt', () => {
      it('Then reads as absent, as git reads a broken ref', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(headPath(ctx), 'not-a-valid-oid\n');

        // Act
        const result = await readCherryPickHead(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given clearCherryPickHead', () => {
    describe('When the file exists', () => {
      it('Then removes it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await writeCherryPickHead(ctx, OID);

        // Act
        await clearCherryPickHead(ctx);

        // Assert
        expect(await ctx.fs.exists(headPath(ctx))).toBe(false);
      });
    });

    describe('When the file is absent', () => {
      it('Then is a no-op (idempotent)', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act + Assert (does not throw)
        await clearCherryPickHead(ctx);
        expect(await ctx.fs.exists(headPath(ctx))).toBe(false);
      });
    });
  });

  describe('Given conflictMergeMsg', () => {
    describe('When the message and conflicting paths are formatted', () => {
      it.each([
        {
          draft: 'pick-A subject',
          paths: ['f.txt' as FilePath],
          expected: 'pick-A subject\n\n# Conflicts:\n#\tf.txt\n',
          label: 'appends a tab-indented Conflicts block to the draft',
        },
        {
          draft: 'msg',
          paths: ['a.txt' as FilePath, 'b/c.txt' as FilePath],
          expected: 'msg\n\n# Conflicts:\n#\ta.txt\n#\tb/c.txt\n',
          label: 'lists every path on its own tab-indented line',
        },
        {
          draft: 'subject\n',
          paths: ['f.txt' as FilePath],
          expected: 'subject\n\n# Conflicts:\n#\tf.txt\n',
          label:
            'collapses to exactly one blank line before the block when the draft already ends with a trailing newline (git bytes)',
        },
        {
          draft: 'subject  \n\n',
          paths: ['f.txt' as FilePath],
          expected: 'subject\n\n# Conflicts:\n#\tf.txt\n',
          label:
            'strips the whole trailing whitespace run, not just one character (proves the strip is greedy — `\\s+$`, not `\\s$`)',
        },
      ])('Then $label', ({ draft, paths, expected }) => {
        // Arrange + Act
        const result = conflictMergeMsg(draft, paths);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given conflictsHint', () => {
    describe('When a conflicted path is listed', () => {
      it.each([
        { label: 'a newline', path: 'a\nb', lines: '#\ta\n# b\n' },
        { label: 'a newline before a TAB', path: 'a\n\tb', lines: '#\ta\n#\tb\n' },
        { label: 'two newlines', path: 'a\n\nb', lines: '#\ta\n#\n# b\n' },
        { label: 'a newline before a hash', path: 'a\n#b', lines: '#\ta\n# #b\n' },
        { label: 'a newline before a space', path: 'a\n b', lines: '#\ta\n#  b\n' },
        { label: 'a leading newline', path: '\nb', lines: '#\t\n# b\n' },
        { label: 'a final newline', path: 'a\n', lines: '#\ta\n#\n' },
        { label: 'a CR before a newline', path: 'a\r\nb', lines: '#\ta\r\n# b\n' },
      ])('Then every line of a path holding $label is commented', ({ path, lines }) => {
        // Arrange
        const sut = conflictsHint;

        // Act
        const result = sut([path as FilePath]);

        // Assert
        expect(result).toBe(`\n# Conflicts:\n${lines}`);
      });

      it.each([
        { label: 'a TAB', path: 'a\tb' },
        { label: 'a double quote', path: 'a"b' },
        { label: 'a CR', path: 'a\rb' },
        { label: 'a final CR', path: 'a\r' },
      ])('Then a path holding $label is written as it is, unquoted', ({ path }) => {
        // Arrange
        const sut = conflictsHint;

        // Act
        const result = sut([path as FilePath]);

        // Assert
        expect(result).toBe(`\n# Conflicts:\n#\t${path}\n`);
      });
    });
  });
});
