import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import {
  __resetConfigCacheForTests,
  findFirstInvalidRenameLimit,
  findFirstInvalidRenames,
  findFirstStatusRenameRefusal,
} from '../../../../src/application/primitives/config-read.js';
import type { Context } from '../../../../src/ports/context.js';

const seed = async (ctx: Context, content: string): Promise<string> => {
  const path = `${ctx.layout.gitDir}/config`;
  await ctx.fs.writeUtf8(path, content);
  return path;
};

beforeEach(() => {
  __resetConfigCacheForTests();
});

describe('findFirstInvalidRenames', () => {
  describe('Given diff.renames = maybe on line 2', () => {
    it('Then it returns the boolean refusal at that line', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenames = maybe\n');
      // Act
      const result = await findFirstInvalidRenames(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'diff.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe.each(['', 'COPY', 'copies', '2', 'true'])('Given diff.renames = %j', (value) => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[diff]\n\trenames = ${value}\n`);
      // Act
      const result = await findFirstInvalidRenames(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given a valueless diff.renames', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\trenames\n');
      // Act
      const result = await findFirstInvalidRenames(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renames = true then maybe', () => {
    it('Then it returns the second entry', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenames = true\n\trenames = maybe\n');
      // Act
      const result = await findFirstInvalidRenames(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'diff.renames', source, line: 3, value: 'maybe' },
      });
    });
  });
});

describe('findFirstInvalidRenameLimit', () => {
  describe('Given diff.renamelimit = abc', () => {
    it('Then it returns the numeric invalid unit refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstInvalidRenameLimit(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given a valueless diff.renamelimit', () => {
    it('Then it returns an empty value with invalid unit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit\n');
      // Act
      const result = await findFirstInvalidRenameLimit(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: '', reason: 'invalid unit' },
      });
    });
  });

  describe('Given diff.renamelimit = 99999999999', () => {
    it('Then it returns the out of range refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = 99999999999\n');
      // Act
      const result = await findFirstInvalidRenameLimit(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: {
          key: 'diff.renamelimit',
          source,
          line: 2,
          value: '99999999999',
          reason: 'out of range',
        },
      });
    });
  });

  describe('Given diff.renamelimit = 5 then abc', () => {
    it('Then it returns the second entry', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = 5\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstInvalidRenameLimit(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 3, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given a diff subsection renamelimit = abc', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff "x"]\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstInvalidRenameLimit(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('findFirstStatusRenameRefusal', () => {
  const REN = '[diff]\n\trenames = maybe\n';

  describe('Given status.renames = false then diff.renames = maybe', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[status]\n\trenames = false\n${REN}`);
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renames = maybe then status.renames = true', () => {
    it('Then it refuses diff.renames', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, `${REN}[status]\n\trenames = true\n`);
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'diff.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe('Given status.renames = maybe', () => {
    it('Then it refuses status.renames', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenames = maybe\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'status.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe('Given status.renamelimit = abc', () => {
    it('Then it refuses status.renamelimit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'status.renamelimit', source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renamelimit = 5 then diff.renamelimit = abc', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[status]\n\trenamelimit = 5\n[diff]\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renamelimit = abc then status.renamelimit = 5', () => {
    it('Then it refuses diff.renamelimit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = abc\n[status]\n\trenamelimit = 5\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renames = true then diff.renames = maybe', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[status]\n\trenames = true\n${REN}`);
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renames = false then diff.renames = maybe', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[diff]\n\trenames = false\n${REN.replace('[diff]\n', '')}`);
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renamelimit = 5 then abc', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\trenamelimit = 5\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given status.renames = maybe then status.renames = true', () => {
    it('Then it refuses the first status.renames', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenames = maybe\n\trenames = true\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'status.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe('Given a valueless diff.renamelimit', () => {
    it('Then it refuses with an empty value', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: '', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renamelimit = -1 then diff.renamelimit = abc', () => {
    it('Then it refuses diff.renamelimit because -1 leaves the slot unset', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 4, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given a status subsection renames = maybe', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[status "x"]\n\trenames = maybe\n');
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given a valueless status.renames then diff.renames = maybe', () => {
    it('Then it sets the slot and returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[status]\n\trenames\n${REN}`);
      // Act
      const result = await findFirstStatusRenameRefusal(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});
