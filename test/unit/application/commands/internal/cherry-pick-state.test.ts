import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  clearCherryPickHead,
  conflictMergeMsg,
  conflictsHint,
  readCherryPickHead,
  withConflictBlock,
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
          draft: 'subject',
          paths: ['f.txt' as FilePath],
          expected: 'subject\n# Conflicts:\n#\tf.txt\n',
          label: 'puts no blank line before the block of a draft with no final LF',
        },
        {
          draft: 'msg\n',
          paths: ['a.txt' as FilePath, 'b/c.txt' as FilePath],
          expected: 'msg\n\n# Conflicts:\n#\ta.txt\n#\tb/c.txt\n',
          label: 'lists every path on its own tab-indented line after one blank line',
        },
        {
          draft: 'subject  \n\n',
          paths: ['f.txt' as FilePath],
          expected: 'subject  \n\n\n# Conflicts:\n#\tf.txt\n',
          label: 'keeps the trailing whitespace and blank lines of the draft',
        },
        {
          draft: '\n \t\nsubject\n',
          paths: ['f.txt' as FilePath],
          expected: 'subject\n\n# Conflicts:\n#\tf.txt\n',
          label: 'drops the leading blank lines of the draft',
        },
      ])('Then $label', ({ draft, paths, expected }) => {
        // Arrange + Act
        const result = conflictMergeMsg(draft, paths);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given conflictsHint under a cleanup mode', () => {
    const CUT_BLOCK =
      '# ------------------------ >8 ------------------------\n' +
      '# Do not modify or remove the line above.\n' +
      '# Everything below it will be ignored.\n' +
      '#\n';

    describe('When the mode is scissors', () => {
      it('Then the block opens with the cut line', () => {
        // Arrange
        const sut = conflictsHint;

        // Act
        const result = sut(['f' as FilePath], 'scissors');

        // Assert
        expect(result).toBe(`\n${CUT_BLOCK}# Conflicts:\n#\tf\n`);
      });
    });

    describe('When the mode is not scissors', () => {
      it.each(['strip', 'whitespace', 'verbatim', undefined] as const)(
        'Then %s writes the block alone',
        (mode) => {
          // Arrange
          const sut = conflictsHint;

          // Act
          const result = sut(['f' as FilePath], mode);

          // Assert
          expect(result).toBe('\n# Conflicts:\n#\tf\n');
        },
      );
    });

    describe('When a draft takes the block under scissors', () => {
      it('Then conflictMergeMsg writes the cut line after the draft', () => {
        // Arrange
        const sut = conflictMergeMsg;

        // Act
        const result = sut('msg\n', ['f' as FilePath], 'scissors');

        // Assert
        expect(result).toBe(`msg\n\n${CUT_BLOCK}# Conflicts:\n#\tf\n`);
      });
    });
  });

  describe('Given a draft that opens with a blank line', () => {
    describe('When withConflictBlock ends it', () => {
      it.each([
        { label: 'no conflict list', conflicts: undefined, block: '' },
        { label: 'an empty conflict list', conflicts: [], block: '\n# Conflicts:\n' },
      ])('Then $label keeps the line and gives the right block', ({ conflicts, block }) => {
        // Arrange
        const sut = withConflictBlock;

        // Act
        const result = sut('\nfooter\n', conflicts, undefined);

        // Assert
        expect(result).toBe(`\nfooter\n${block}`);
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
