import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import {
  __resetConfigCacheForTests,
  findFirstInvalidDiffAlgorithm,
  findFirstInvalidIgnoreSubmodules,
  findFirstInvalidIndentHeuristic,
  findFirstInvalidRenameLimit,
  findFirstInvalidRenames,
  findFirstInvalidSuppressBlankEmpty,
  findFirstStatusRenameRefusal,
  readConfig,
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
  describe('Given diff.renames = maybe on line 2, When the finder scans the config', () => {
    it('Then it returns the boolean refusal at that line', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenames = maybe\n');
      const sut = findFirstInvalidRenames;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'diff.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe.each(['', 'COPY', 'copies', '2', 'true'])(
    'Given diff.renames = %j, When the finder scans the config',
    (value) => {
      it('Then it returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[diff]\n\trenames = ${value}\n`);
        const sut = findFirstInvalidRenames;
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toBeUndefined();
      });
    },
  );

  describe('Given a valueless diff.renames, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\trenames\n');
      const sut = findFirstInvalidRenames;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renames = true then maybe, When the finder scans the config', () => {
    it('Then it returns the second entry', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenames = true\n\trenames = maybe\n');
      const sut = findFirstInvalidRenames;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'diff.renames', source, line: 3, value: 'maybe' },
      });
    });
  });
});

describe.each([
  {
    name: 'findFirstInvalidSuppressBlankEmpty',
    find: findFirstInvalidSuppressBlankEmpty,
    spelling: 'suppressBlankEmpty',
    key: 'diff.suppressblankempty',
  },
  {
    name: 'findFirstInvalidSuppressBlankEmpty (alias)',
    find: findFirstInvalidSuppressBlankEmpty,
    spelling: 'Suppress-Blank-Empty',
    key: 'diff.suppress-blank-empty',
  },
  {
    name: 'findFirstInvalidIndentHeuristic',
    find: findFirstInvalidIndentHeuristic,
    spelling: 'indentHeuristic',
    key: 'diff.indentheuristic',
  },
])('$name', ({ find, spelling, key }) => {
  describe(`Given diff.${spelling} = maybe`, () => {
    describe('When the finder scans the config', () => {
      it('Then it returns the refusal naming the spelling used', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const source = await seed(ctx, `[diff]\n\t${spelling} = maybe\n`);
        const sut = find;
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toEqual({
          kind: 'boolean',
          entry: { key, source, line: 2, value: 'maybe' },
        });
      });
    });
  });

  describe(`Given a good diff.${spelling} then a bad one`, () => {
    describe('When the finder scans the config', () => {
      it('Then it returns the bad entry', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const source = await seed(ctx, `[diff]\n\t${spelling} = true\n\t${spelling} = maybe\n`);
        const sut = find;
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toEqual({
          kind: 'boolean',
          entry: { key, source, line: 3, value: 'maybe' },
        });
      });
    });
  });

  describe.each([
    { label: 'a valueless entry', config: `[diff]\n\t${spelling}\n` },
    { label: 'a good value', config: `[diff]\n\t${spelling} = false\n` },
    { label: 'a bad value under a subsection', config: `[diff "x"]\n\t${spelling} = maybe\n` },
  ])('Given $label', ({ config }) => {
    describe('When the finder scans the config', () => {
      it('Then it returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);
        const sut = find;
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('findFirstInvalidRenameLimit', () => {
  describe('Given diff.renamelimit = 2147483647, When the finder scans the config', () => {
    it('Then it accepts the C int bound', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\trenamelimit = 2147483647\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual(undefined);
    });
  });

  describe('Given diff.renamelimit = -2147483648, When the finder scans the config', () => {
    it('Then it accepts the C int bound', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\trenamelimit = -2147483648\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual(undefined);
    });
  });

  describe('Given diff.renamelimit = 2147483648, When the finder scans the config', () => {
    it('Then it returns the out of range refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = 2147483648\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: {
          key: 'diff.renamelimit',
          source,
          line: 2,
          value: '2147483648',
          reason: 'out of range',
        },
      });
    });
  });

  describe('Given diff.renamelimit = -2147483649, When the finder scans the config', () => {
    it('Then it returns the out of range refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = -2147483649\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: {
          key: 'diff.renamelimit',
          source,
          line: 2,
          value: '-2147483649',
          reason: 'out of range',
        },
      });
    });
  });
  describe('Given diff.renamelimit = abc, When the finder scans the config', () => {
    it('Then it returns the numeric invalid unit refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = abc\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given a valueless diff.renamelimit, When the finder scans the config', () => {
    it('Then it returns an empty value with invalid unit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: '', reason: 'invalid unit' },
      });
    });
  });

  describe('Given diff.renamelimit = 99999999999, When the finder scans the config', () => {
    it('Then it returns the out of range refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = 99999999999\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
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

  describe('Given diff.renamelimit = 5 then abc, When the finder scans the config', () => {
    it('Then it returns the second entry', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = 5\n\trenamelimit = abc\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 3, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given a diff subsection renamelimit = abc, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff "x"]\n\trenamelimit = abc\n');
      const sut = findFirstInvalidRenameLimit;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('findFirstStatusRenameRefusal', () => {
  const REN = '[diff]\n\trenames = maybe\n';

  describe('Given status.renames = false then diff.renames = maybe, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[status]\n\trenames = false\n${REN}`);
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renames = maybe then status.renames = true, When the finder scans the config', () => {
    it('Then it refuses diff.renames', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, `${REN}[status]\n\trenames = true\n`);
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'diff.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe('Given status.renames = maybe, When the finder scans the config', () => {
    it('Then it refuses status.renames', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenames = maybe\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'status.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe('Given status.renamelimit = abc, When the finder scans the config', () => {
    it('Then it refuses status.renamelimit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenamelimit = abc\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'status.renamelimit', source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renamelimit = 5 then diff.renamelimit = abc, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[status]\n\trenamelimit = 5\n[diff]\n\trenamelimit = abc\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renamelimit = abc then status.renamelimit = 5, When the finder scans the config', () => {
    it('Then it refuses diff.renamelimit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit = abc\n[status]\n\trenamelimit = 5\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renamelimit = 5 then -1 then diff.renamelimit = abc, When the finder scans the config', () => {
    it('Then it refuses diff.renamelimit because the status slot reopened', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(
        ctx,
        '[status]\n\trenamelimit = 5\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc\n',
      );
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 5, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given diff.renamelimit = 1 then status.renamelimit = -1 then diff.renamelimit = abc, When the finder scans the config', () => {
    it('Then it refuses the second diff.renamelimit', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(
        ctx,
        '[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc\n',
      );
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 6, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renames = true then diff.renames = maybe, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[status]\n\trenames = true\n${REN}`);
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renames = false then diff.renames = maybe, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[diff]\n\trenames = false\n${REN.replace('[diff]\n', '')}`);
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.renamelimit = 5 then abc, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\trenamelimit = 5\n\trenamelimit = abc\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given status.renames = maybe then status.renames = true, When the finder scans the config', () => {
    it('Then it refuses the first status.renames', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenames = maybe\n\trenames = true\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key: 'status.renames', source, line: 2, value: 'maybe' },
      });
    });
  });

  describe('Given a valueless diff.renamelimit, When the finder scans the config', () => {
    it('Then it refuses with an empty value', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\trenamelimit\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 2, value: '', reason: 'invalid unit' },
      });
    });
  });

  describe('Given status.renamelimit = -1 then diff.renamelimit = abc, When the finder scans the config', () => {
    it('Then it refuses diff.renamelimit because -1 leaves the slot unset', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key: 'diff.renamelimit', source, line: 4, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe('Given a status subsection renames = maybe, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[status "x"]\n\trenames = maybe\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given a valueless status.renames then diff.renames = maybe, When the finder scans the config', () => {
    it('Then it sets the slot and returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[status]\n\trenames\n${REN}`);
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('findFirstInvalidDiffAlgorithm', () => {
  describe('Given diff.algorithm = bogus on line 2, When the finder scans the config', () => {
    it('Then it returns the unknown refusal at that line', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\talgorithm = bogus\n');
      const sut = findFirstInvalidDiffAlgorithm;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'unknown',
        entry: { key: 'diff.algorithm', source, line: 2, value: 'bogus' },
      });
    });
  });

  describe('Given a valueless diff.algorithm, When the finder scans the config', () => {
    it('Then it returns the valueless refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\talgorithm\n');
      const sut = findFirstInvalidDiffAlgorithm;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'valueless',
        entry: { key: 'diff.algorithm', source, line: 2 },
      });
    });
  });

  describe('Given diff.algorithm = Histogram, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\tALGORITHM = Histogram\n');
      const sut = findFirstInvalidDiffAlgorithm;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given diff.algorithm = patience then diff.algorithm = bogus, When the finder scans the config', () => {
    it('Then it refuses the second entry', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\talgorithm = patience\n\talgorithm = bogus\n');
      const sut = findFirstInvalidDiffAlgorithm;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'unknown',
        entry: { key: 'diff.algorithm', source, line: 3, value: 'bogus' },
      });
    });
  });

  describe('Given a driver subsection algorithm = bogus, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff "foo"]\n\talgorithm = bogus\n');
      const sut = findFirstInvalidDiffAlgorithm;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('findFirstInvalidIgnoreSubmodules', () => {
  describe.each(['bogus', 'ALL'])(
    'Given diff.ignoreSubmodules = %s on line 2, When the finder scans the config',
    (value) => {
      it('Then it returns the enum refusal at that line', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const source = await seed(ctx, `[diff]\n\tignoreSubmodules = ${value}\n`);
        const sut = findFirstInvalidIgnoreSubmodules;
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toEqual({
          kind: 'enum',
          entry: { key: 'diff.ignoresubmodules', source, line: 2, value },
        });
      });
    },
  );

  describe('Given a valueless diff.ignoreSubmodules, When the finder scans the config', () => {
    it('Then it returns the valueless refusal', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, '[diff]\n\tignoreSubmodules\n');
      const sut = findFirstInvalidIgnoreSubmodules;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'valueless',
        entry: { key: 'diff.ignoresubmodules', source, line: 2 },
      });
    });
  });

  describe('Given diff.ignoreSubmodules = all, When the finder scans the config', () => {
    it('Then it returns undefined', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[diff]\n\tignoresubmodules = all\n');
      const sut = findFirstInvalidIgnoreSubmodules;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('findFirstStatusRenameRefusal beyond the status and diff sections', () => {
  describe('Given merge.renames = maybe and merge.renamelimit = abc, When the finder scans the config', () => {
    it('Then it returns undefined because status reads neither key', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[merge]\n\trenames = maybe\n\trenamelimit = abc\n');
      const sut = findFirstStatusRenameRefusal;
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('the rename finders on mixed-case sections and keys', () => {
  describe.each([
    {
      finder: 'findFirstStatusRenameRefusal',
      sut: findFirstStatusRenameRefusal,
      label: '[Status] RenameLimit = abc',
      config: '[Status]\n\tRenameLimit = abc\n',
      key: 'status.renamelimit',
    },
    {
      finder: 'findFirstStatusRenameRefusal',
      sut: findFirstStatusRenameRefusal,
      label: '[Diff] RenameLimit = abc',
      config: '[Diff]\n\tRenameLimit = abc\n',
      key: 'diff.renamelimit',
    },
    {
      finder: 'findFirstInvalidRenameLimit',
      sut: findFirstInvalidRenameLimit,
      label: '[Diff] RenameLimit = abc',
      config: '[Diff]\n\tRenameLimit = abc\n',
      key: 'diff.renamelimit',
    },
  ])('Given $label, When $finder scans the config', ({ sut, config, key }) => {
    it('Then it refuses the lower-cased key at line 2', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, config);
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'numeric',
        entry: { key, source, line: 2, value: 'abc', reason: 'invalid unit' },
      });
    });
  });

  describe.each([
    {
      finder: 'findFirstStatusRenameRefusal',
      sut: findFirstStatusRenameRefusal,
      label: '[Status] Renames = maybe',
      config: '[Status]\n\tRenames = maybe\n',
      key: 'status.renames',
    },
    {
      finder: 'findFirstStatusRenameRefusal',
      sut: findFirstStatusRenameRefusal,
      label: '[Diff] Renames = maybe',
      config: '[Diff]\n\tRenames = maybe\n',
      key: 'diff.renames',
    },
    {
      finder: 'findFirstInvalidRenames',
      sut: findFirstInvalidRenames,
      label: '[Diff] Renames = maybe',
      config: '[Diff]\n\tRenames = maybe\n',
      key: 'diff.renames',
    },
  ])('Given $label, When $finder scans the config', ({ sut, config, key }) => {
    it('Then it refuses the lower-cased key at line 2', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const source = await seed(ctx, config);
      // Act
      const result = await sut(ctx);
      // Assert
      expect(result).toEqual({
        kind: 'boolean',
        entry: { key, source, line: 2, value: 'maybe' },
      });
    });
  });
});

describe('readConfig diff driver sections', () => {
  describe('Given an empty [diff "emp"] section', () => {
    describe('When the config is read', () => {
      it('Then no driver is registered', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "emp"]\n');
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.diff).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "emp"] section with only an unknown key', () => {
    describe('When the config is read', () => {
      it('Then the driver is registered with no setting', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "emp"]\n\tnoSuchKey = 1\n');
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.diff).toEqual(new Map([['emp', {}]]));
      });
    });
  });

  describe('Given a [diff "a"] section with binary = false, then an empty one', () => {
    describe('When the config is read', () => {
      it('Then the driver keeps binary = false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "a"]\n\tbinary = false\n[diff "a"]\n');
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.diff).toEqual(new Map([['a', { binary: false }]]));
      });
    });
  });
});

interface HeadingConfigRow {
  readonly label: string;
  readonly config: string;
  readonly driver: object;
}

const HEADING_CONFIG_ROWS: ReadonlyArray<HeadingConfigRow> = [
  {
    label: 'an xfuncname',
    config: '[diff "a"]\n\txfuncname = ^(x)$\n',
    driver: { heading: { patterns: '^(x)$', dialect: 'extended' } },
  },
  {
    label: 'a funcname',
    config: '[diff "a"]\n\tfuncname = ^x$\n',
    driver: { heading: { patterns: '^x$', dialect: 'basic' } },
  },
  {
    label: 'a funcname after an xfuncname',
    config: '[diff "a"]\n\txfuncname = e\n\tFuncName = b\n',
    driver: { heading: { patterns: 'b', dialect: 'basic' } },
  },
  {
    label: 'an xfuncname after a funcname, in a second section',
    config: '[diff "a"]\n\tfuncname = b\n[diff "a"]\n\tXFuncName = e\n',
    driver: { heading: { patterns: 'e', dialect: 'extended' } },
  },
  {
    label: 'a valueless xfuncname after a funcname',
    config: '[diff "a"]\n\tfuncname = b\n\txfuncname\n',
    driver: { heading: { patterns: 'b', dialect: 'basic' } },
  },
  {
    label: 'a known algorithm',
    config: '[diff "a"]\n\talgorithm = Histogram\n',
    driver: { algorithm: 'histogram' },
  },
  {
    label: 'an unknown algorithm after a known one',
    config: '[diff "a"]\n\talgorithm = patience\n\talgorithm = bogus\n',
    driver: { algorithm: 'patience' },
  },
  {
    label: 'a valueless algorithm',
    config: '[diff "a"]\n\talgorithm\n',
    driver: {},
  },
];

describe('readConfig diff driver heading and algorithm', () => {
  describe.each(HEADING_CONFIG_ROWS)('Given $label', (row) => {
    describe('When the config is read', () => {
      it('Then the driver holds what git would use', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, row.config);
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.diff?.get('a')).toStrictEqual(row.driver);
      });
    });
  });
});
