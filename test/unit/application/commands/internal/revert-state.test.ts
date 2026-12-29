import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  clearRevertHead,
  readRevertHead,
  revertMessage,
  writeRevertHead,
} from '../../../../../src/application/commands/internal/revert-state.js';
import type { CommitData } from '../../../../../src/domain/objects/commit.js';
import type { AuthorIdentity, ObjectId } from '../../../../../src/domain/objects/index.js';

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
  `${ctx.layout.gitDir}/REVERT_HEAD`;

const IDENT: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1700000000,
  timezoneOffset: '+0000',
};
const commitWith = (message: string): CommitData => ({
  tree: 'b'.repeat(40) as ObjectId,
  parents: [],
  author: IDENT,
  committer: IDENT,
  message,
  extraHeaders: [],
});

describe('revert-state', () => {
  describe('Given revertMessage', () => {
    describe('When the revert message is built', () => {
      it.each([
        {
          message: 'second commit',
          expected: `Revert "second commit"\n\nThis reverts commit ${OID}.\n`,
          label: 'a single-line source message builds the git-faithful Revert message',
        },
        {
          message: 'subject line\n\nbody paragraph',
          expected: `Revert "subject line"\n\nThis reverts commit ${OID}.\n`,
          label: 'a source message with a body uses only the subject (first line)',
        },
        {
          message: '\n \ns\n',
          expected: `Revert "s"\n\nThis reverts commit ${OID}.\n`,
          label: 'a source message that opens with blank lines uses its first line of text',
        },
      ])('Then $label', ({ message, expected }) => {
        // Arrange + Act
        const result = revertMessage(commitWith(message), OID);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a source subject that holds quotes, backslashes or a revert title', () => {
    describe('When the revert message is built', () => {
      it.each([
        { subject: 'say "hi"', expected: 'Revert "say "hi""' },
        { subject: 'a\\b', expected: 'Revert "a\\b"' },
        { subject: '', expected: 'Revert ""' },
        { subject: 'Revert "x"', expected: 'Reapply "x"' },
        { subject: 'Revert "x', expected: 'Reapply "x' },
        { subject: 'Revert ""', expected: 'Reapply ""' },
        { subject: 'Revert "', expected: 'Reapply "' },
        { subject: 'Revert "x" and more', expected: 'Reapply "x" and more' },
        { subject: 'Revert "Revert x"', expected: 'Reapply "Revert x"' },
        { subject: 'Revert "Reapply "x""', expected: 'Reapply "Reapply "x""' },
        { subject: 'Revert "Revert "x""', expected: 'Revert "Revert "Revert "x"""' },
        { subject: 'Reapply "x"', expected: 'Revert "Reapply "x""' },
        { subject: 'revert "x"', expected: 'Revert "revert "x""' },
        { subject: ' Revert "x"', expected: 'Revert " Revert "x""' },
        { subject: 'Revert x', expected: 'Revert "Revert x"' },
      ])('Then the title over $subject is $expected', ({ subject, expected }) => {
        // Arrange
        const sut = revertMessage;

        // Act
        const result = sut(commitWith(`${subject}\n`), OID);

        // Assert
        expect(result).toBe(`${expected}\n\nThis reverts commit ${OID}.\n`);
      });
    });
  });

  describe('Given writeRevertHead', () => {
    describe('When a reverted commit id is written', () => {
      it('Then the file holds the oid plus a trailing LF', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeRevertHead(ctx, OID);

        // Assert
        expect(await ctx.fs.readUtf8(headPath(ctx))).toBe(`${OID}\n`);
      });
    });
  });

  describe('Given readRevertHead', () => {
    describe('When REVERT_HEAD exists', () => {
      it('Then returns the recorded oid', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await writeRevertHead(ctx, OID);

        // Act
        const result = await readRevertHead(ctx);

        // Assert
        expect(result).toBe(OID);
      });
    });

    describe('When REVERT_HEAD is absent', () => {
      it('Then returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await readRevertHead(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When REVERT_HEAD is corrupt', () => {
      it('Then reads as absent, as git reads a broken ref', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(headPath(ctx), 'not-a-valid-oid\n');

        // Act
        const result = await readRevertHead(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given clearRevertHead', () => {
    describe('When the file exists', () => {
      it('Then removes it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await writeRevertHead(ctx, OID);

        // Act
        await clearRevertHead(ctx);

        // Assert
        expect(await ctx.fs.exists(headPath(ctx))).toBe(false);
      });
    });

    describe('When the file is absent', () => {
      it('Then is a no-op (idempotent)', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act + Assert (does not throw)
        await clearRevertHead(ctx);
        expect(await ctx.fs.exists(headPath(ctx))).toBe(false);
      });
    });
  });
});
