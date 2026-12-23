import { describe, expect, it } from 'vitest';

import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import {
  buildSimilarityContentKindResolver,
  resolveSimilarityOverride,
} from '../../../../../src/application/primitives/internal/resolve-similarity-content-kind.js';
import type { FilePath } from '../../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../../src/ports/context.js';

const seed = async (ctx: Context, path: string, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(path, content);
};

const seedConfig = async (ctx: Context, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, content);
  invalidateConfigCache(ctx);
};

describe('resolveSimilarityOverride', () => {
  describe('Given the diff attribute is false (-diff)', () => {
    describe('When resolveSimilarityOverride is called', () => {
      it('Then returns binary regardless of driverBinary', () => {
        // Arrange + Act
        const result = resolveSimilarityOverride(false, undefined);

        // Assert
        expect(result).toBe('binary');
      });
    });
  });

  describe('Given the diff attribute is true (bare diff)', () => {
    describe('When resolveSimilarityOverride is called', () => {
      it('Then returns text regardless of driverBinary', () => {
        // Arrange + Act
        const result = resolveSimilarityOverride(true, true);

        // Assert
        expect(result).toBe('text');
      });
    });
  });

  describe('Given the diff attribute is unspecified', () => {
    describe.each([
      { driverBinary: true, expected: 'binary' },
      { driverBinary: false, expected: 'text' },
      { driverBinary: undefined, expected: undefined },
    ])('When the default driver binary is $driverBinary', ({ driverBinary, expected }) => {
      it(`Then returns ${expected}`, () => {
        // Arrange
        const sut = resolveSimilarityOverride;

        // Act
        const result = sut('unspecified', driverBinary);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given the diff attribute names a driver', () => {
    describe('When the driver config sets binary=true', () => {
      it('Then returns binary', () => {
        // Arrange + Act
        const result = resolveSimilarityOverride({ set: 'drv' }, true);

        // Assert
        expect(result).toBe('binary');
      });
    });

    describe('When the driver config sets binary=false', () => {
      it('Then returns text', () => {
        // Arrange + Act
        const result = resolveSimilarityOverride({ set: 'drv' }, false);

        // Assert
        expect(result).toBe('text');
      });
    });

    describe('When the driver has no binary config', () => {
      it('Then returns undefined (content sniff decides)', () => {
        // Arrange + Act
        const result = resolveSimilarityOverride({ set: 'drv' }, undefined);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('buildSimilarityContentKindResolver', () => {
  describe('Given a repository with no gitattributes at all', () => {
    describe('When overrideFor is called for any path', () => {
      it('Then resolves undefined (content sniff decides)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file.txt' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a path matched by -diff in .gitattributes', () => {
    describe('When overrideFor is called', () => {
      it('Then resolves binary', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `${ctx.layout.workDir}/.gitattributes`, '*.bin -diff\n');
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file.bin' as FilePath);

        // Assert
        expect(result).toBe('binary');
      });
    });
  });

  describe('Given a path matched by bare diff in .gitattributes', () => {
    describe('When overrideFor is called', () => {
      it('Then resolves text', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `${ctx.layout.workDir}/.gitattributes`, '*.txt diff\n');
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file.txt' as FilePath);

        // Assert
        expect(result).toBe('text');
      });
    });
  });

  describe('Given a path with diff=<name> and [diff "<name>"] binary=true', () => {
    describe('When overrideFor is called', () => {
      it('Then resolves binary', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `${ctx.layout.workDir}/.gitattributes`, '*.drv diff=custom\n');
        await seedConfig(ctx, '[diff "custom"]\n\tbinary = true\n');
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file.drv' as FilePath);

        // Assert
        expect(result).toBe('binary');
      });
    });
  });

  describe('Given a path with diff=<name> and no [diff "<name>"] section at all', () => {
    describe('When overrideFor is called', () => {
      it('Then resolves undefined (content sniff decides)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `${ctx.layout.workDir}/.gitattributes`, '*.drv diff=ghost\n');
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file.drv' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given the same path is resolved twice', () => {
    describe('When overrideFor is called twice without awaiting between calls', () => {
      it('Then the second call reuses the first call in-flight promise', () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const first = sut.overrideFor('file.txt' as FilePath);
        const second = sut.overrideFor('file.txt' as FilePath);

        // Assert
        expect(second).toBe(first);
      });
    });
  });
});

describe('buildSimilarityContentKindResolver under diff.default.binary', () => {
  const ROWS = [
    { label: 'no diff attribute', attribute: '', follows: true },
    { label: 'a name no driver has', attribute: 'diff=ghost', follows: true },
    { label: 'the default driver by name', attribute: 'diff=default', follows: true },
    { label: 'a built-in driver name', attribute: 'diff=python', follows: false },
    { label: 'a configured driver name', attribute: 'diff=custom', follows: false },
  ];
  const DEFAULTS = [
    { setting: 'true', verdict: 'binary' },
    { setting: 'false', verdict: 'text' },
  ];

  describe.each(DEFAULTS)('Given diff.default.binary is $setting', ({ setting, verdict }) => {
    describe.each(ROWS)('When overrideFor meets $label', ({ attribute, follows }) => {
      it(`Then the default verdict ${follows ? 'applies' : 'does not apply'}`, async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `${ctx.layout.workDir}/.gitattributes`, `file ${attribute}\n`);
        await seedConfig(
          ctx,
          `[diff "default"]\n\tbinary = ${setting}\n[diff "custom"]\n\ttextconv = cat\n`,
        );
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file' as FilePath);

        // Assert
        expect(result).toBe(follows ? verdict : undefined);
      });
    });

    describe('When overrideFor meets a bare diff attribute', () => {
      it('Then resolves text', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `${ctx.layout.workDir}/.gitattributes`, 'file diff\n');
        await seedConfig(ctx, `[diff "default"]\n\tbinary = ${setting}\n`);
        const sut = buildSimilarityContentKindResolver(ctx);

        // Act
        const result = await sut.overrideFor('file' as FilePath);

        // Assert
        expect(result).toBe('text');
      });
    });
  });
});
