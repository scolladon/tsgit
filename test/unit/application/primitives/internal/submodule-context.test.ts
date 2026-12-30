import { describe, expect, it } from 'vitest';

import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  deriveGitlinkContext,
  deriveSubmoduleCloneContext,
  deriveSubmoduleContext,
  moduleGitDir,
  reachesModule,
} from '../../../../../src/application/primitives/internal/submodule-context.js';
import { commonGitDir } from '../../../../../src/application/primitives/path-layout.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { withoutRawBytes } from '../fixtures.js';

const seedHead = async (
  ctx: ReturnType<typeof createMemoryContext>,
  name: string,
): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/modules/${name}/HEAD`, 'ref: refs/heads/main\n');
};

describe('Given a gitlink path x\\y', () => {
  describe('When the submodule context is derived under Windows path syntax', () => {
    it('Then it throws INVALID_INDEX_ENTRY with the backslash reason', async () => {
      // Arrange
      const ctx = { ...createMemoryContext(), windowsPathSyntax: true };

      // Act
      let caught: unknown;
      try {
        await deriveSubmoduleContext(ctx, 'm', 'x\\y' as FilePath);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as { data: unknown }).data).toStrictEqual({
        code: 'INVALID_INDEX_ENTRY',
        offset: -1,
        reason: 'backslash rejected under Windows path syntax',
      });
    });
  });

  describe('When derived under POSIX path syntax', () => {
    it('Then the child work directory holds the backslash verbatim', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedHead(ctx, 'm');

      // Act
      const result = await deriveSubmoduleContext(ctx, 'm', 'x\\y' as FilePath);

      // Assert
      expect(result?.layout.workDir).toBe(`${ctx.layout.workDir}/x\\y`);
    });
  });
});

describe('Given a superproject Context and a submodule name', () => {
  describe('When the absorbed gitdir is present', () => {
    it('Then a child Context targeting modules/<name> is returned', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedHead(ctx, 'libs/a');
      // Act
      const result = await deriveSubmoduleContext(ctx, 'libs/a', 'libs/a' as FilePath);
      // Assert
      expect(result?.layout.gitDir).toBe(`${ctx.layout.gitDir}/modules/libs/a`);
      expect(result?.layout.workDir).toBe(`${ctx.layout.workDir}/libs/a`);
      expect(result?.cwd).toBe(`${ctx.layout.workDir}/libs/a`);
    });

    it('Then promisor and hooks are dropped from the child', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedHead(ctx, 'm');
      // Act
      const result = await deriveSubmoduleContext(ctx, 'm', 'm' as FilePath);
      // Assert
      expect(result?.promisor).toBeUndefined();
      expect(result?.hooks).toBeUndefined();
    });

    it('Then a configured homeDir propagates to the child layout', async () => {
      // Arrange
      const ctx = createMemoryContext({ homeDir: '/home/u' });
      await seedHead(ctx, 'm');
      // Act
      const result = await deriveSubmoduleContext(ctx, 'm', 'm' as FilePath);
      // Assert
      expect(result?.layout.homeDir).toBe('/home/u');
    });

    it("Then the child's refStorage is 'files' — not inherited from a reftable parent", async () => {
      // Arrange — a submodule is its own repository and can declare its own
      // extensions.refStorage, independent of the parent's; this derivation
      // does not run the Stage-2 scan, so it must not silently copy the
      // parent's value either.
      const parent = createMemoryContext();
      const ctx = { ...parent, layout: { ...parent.layout, refStorage: 'reftable' as const } };
      await seedHead(ctx, 'm');
      // Act
      const result = await deriveSubmoduleContext(ctx, 'm', 'm' as FilePath);
      // Assert
      expect(result?.layout.refStorage).toBe('files');
    });
  });

  describe('When no child Context can be derived', () => {
    it.each([
      {
        label: 'the submodule is not checked out',
        arrange: async (): Promise<{
          name: string | undefined;
          path: FilePath;
          visited: ReadonlySet<string> | undefined;
        }> => ({ name: 'absent', path: 'absent' as FilePath, visited: undefined }),
      },
      {
        label: 'the name is undefined',
        arrange: async (): Promise<{
          name: string | undefined;
          path: FilePath;
          visited: ReadonlySet<string> | undefined;
        }> => ({ name: undefined, path: 'x' as FilePath, visited: undefined }),
      },
      {
        label: 'the child gitdir is already visited (cycle)',
        arrange: async (
          ctx: ReturnType<typeof createMemoryContext>,
        ): Promise<{
          name: string | undefined;
          path: FilePath;
          visited: ReadonlySet<string> | undefined;
        }> => {
          await seedHead(ctx, 'm');
          return {
            name: 'm',
            path: 'm' as FilePath,
            visited: new Set([`${ctx.layout.gitDir}/modules/m`]),
          };
        },
      },
    ])('Then no child Context is returned ($label)', async ({ arrange }) => {
      // Arrange
      const ctx = createMemoryContext();
      const { name, path, visited } = await arrange(ctx);

      // Act
      const result = await deriveSubmoduleContext(ctx, name, path, visited);

      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('Given a superproject Context and a not-yet-cloned submodule', () => {
  describe('When deriving the clone-target Context (no HEAD guard)', () => {
    it('Then a child Context targeting modules/<name> is returned even though the gitdir is absent', () => {
      // Arrange
      const ctx = createMemoryContext();
      // Act — no HEAD seeded: the gitdir is about to be created by clone
      const result = deriveSubmoduleCloneContext(ctx, 'libs/a', 'libs/a' as FilePath);
      // Assert
      expect(result.layout.gitDir).toBe(`${ctx.layout.gitDir}/modules/libs/a`);
      expect(result.layout.workDir).toBe(`${ctx.layout.workDir}/libs/a`);
      expect(result.cwd).toBe(`${ctx.layout.workDir}/libs/a`);
      expect(result.layout.bare).toBe(false);
    });

    it('Then promisor and hooks are dropped while transport and config are inherited', () => {
      // Arrange
      const ctx = createMemoryContext();
      // Act
      const result = deriveSubmoduleCloneContext(ctx, 'm', 'm' as FilePath);
      // Assert
      expect(result.promisor).toBeUndefined();
      expect(result.hooks).toBeUndefined();
      expect(result.transport).toBe(ctx.transport);
      expect(result.config).toBe(ctx.config);
    });

    it('Then a configured homeDir propagates to the child layout', () => {
      // Arrange
      const ctx = createMemoryContext({ homeDir: '/home/u' });
      // Act
      const result = deriveSubmoduleCloneContext(ctx, 'm', 'm' as FilePath);
      // Assert
      expect(result.layout.homeDir).toBe('/home/u');
    });
  });
});

describe('deriveSubmoduleContext — the acceptance verdicts', () => {
  describe('Given a superproject layout the acceptance tier refused', () => {
    describe('When the submodule context is derived', () => {
      it('Then all four verdict fields survive the derivation', async () => {
        // Arrange — a submodule of a refused superproject must not read as
        // accepted; it shares the superproject's common dir, so it is the very
        // config the gate declined to open.
        const base = createMemoryContext();
        await seedHead(base, 'libs/a');
        const parent = {
          ...base,
          layout: {
            ...base.layout,
            untrusted: true as const,
            implicitBare: true as const,
            foreignPath: '/foreign/gitdir',
            formatRefusal: { kind: 'version' as const, version: 99 },
          },
        };

        // Act
        const result = await deriveSubmoduleContext(parent, 'libs/a', 'libs/a' as FilePath);

        // Assert
        expect(result?.layout.untrusted).toBe(true);
        expect(result?.layout.implicitBare).toBe(true);
        expect(result?.layout.foreignPath).toBe('/foreign/gitdir');
        expect(result?.layout.formatRefusal).toStrictEqual({ kind: 'version', version: 99 });
      });
    });
  });

  describe('Given a superproject layout the acceptance tier accepted', () => {
    describe('When the submodule context is derived', () => {
      it('Then no verdict key is present at all, not merely undefined', async () => {
        // Arrange
        const parent = createMemoryContext();
        await seedHead(parent, 'libs/a');

        // Act
        const result = await deriveSubmoduleContext(parent, 'libs/a', 'libs/a' as FilePath);

        // Assert
        expect(result).toBeDefined();
        expect('untrusted' in (result?.layout ?? {})).toBe(false);
        expect('formatRefusal' in (result?.layout ?? {})).toBe(false);
      });
    });
  });
});

describe('Given a gitlink repository reached through its own filesystem', () => {
  describe('When the gitlink context is derived with that filesystem', () => {
    it('Then the child reads through it and keeps the parent layout otherwise', () => {
      // Arrange
      const ctx = createMemoryContext();
      const reaching = createMemoryContext().fs;
      const sut = deriveGitlinkContext;

      // Act
      const child = sut(ctx, '/elsewhere/.git', 'sub' as FilePath, { fs: reaching });

      // Assert
      expect(child.fs).toBe(reaching);
      expect(child.layout.gitDir).toBe('/elsewhere/.git');
      expect(child.layout.workDir).toBe(`${ctx.layout.workDir}/sub`);
    });
  });

  describe('When the gitlink context is derived without one', () => {
    it('Then the child shares the parent filesystem', () => {
      // Arrange
      const ctx = createMemoryContext();
      const sut = deriveGitlinkContext;

      // Act
      const child = sut(ctx, '/elsewhere/.git', 'sub' as FilePath);

      // Assert
      expect(child.fs).toBe(ctx.fs);
    });
  });

  describe.each([
    {
      label: 'another directory',
      commonDir: '/shared/.git',
      expected: '/shared/.git',
      named: '/shared/.git',
    },
    {
      label: 'the git directory itself',
      commonDir: '/elsewhere/.git',
      expected: '/elsewhere/.git',
      named: undefined,
    },
  ])(
    'When the gitlink context is given $label as its common dir',
    ({ commonDir, expected, named }) => {
      it('Then the child resolves shared refs there', () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = deriveGitlinkContext;

        // Act
        const child = sut(ctx, '/elsewhere/.git', 'sub' as FilePath, { commonDir });

        // Assert
        expect(commonGitDir(child)).toBe(expected);
        expect(child.layout.commonDir).toBe(named);
        expect(child.layout.gitDir).toBe('/elsewhere/.git');
      });
    },
  );

  describe('When the gitlink context is derived without a common dir', () => {
    it('Then the child layout names none', () => {
      // Arrange
      const ctx = createMemoryContext();
      const sut = deriveGitlinkContext;

      // Act
      const child = sut(ctx, '/elsewhere/.git', 'sub' as FilePath);

      // Assert
      expect(Object.keys(child.layout)).not.toContain('commonDir');
    });
  });
});

describe('Given a file system whose paths hold raw bytes', () => {
  describe('When the git directory of a submodule named by a raw byte is asked', () => {
    it('Then its path holds the escape of that byte', () => {
      // Arrange
      const ctx = createMemoryContext();
      const sut = moduleGitDir;

      // Act
      const result = sut(ctx, 's\uDCE9');

      // Assert
      expect(result).toBe(`${ctx.layout.gitDir}/modules/s\uDCE9`);
    });
  });
});

describe('Given a file system that holds no raw bytes', () => {
  describe('When the git directory of a submodule with a plain name is asked', () => {
    it('Then its path holds the name', () => {
      // Arrange
      const ctx = withoutRawBytes(createMemoryContext());
      const sut = moduleGitDir;

      // Act
      const result = sut(ctx, 'caf\u00E9');

      // Assert
      expect(result).toBe(`${ctx.layout.gitDir}/modules/caf\u00E9`);
    });
  });
});

const NO_PATH_ROWS = [
  { label: 'a lone surrogate that is no escape', name: '\uD800', arm: (ctx: Context) => ctx },
  {
    label: 'two escapes that spell one character',
    name: '\uDCC3\uDCA9',
    arm: (ctx: Context) => ctx,
  },
  { label: 'an escape no path can hold', name: 's\uDCE9', arm: withoutRawBytes },
];

describe('Given a submodule name that no path spells', () => {
  describe('When its git directory is asked', () => {
    it.each(NO_PATH_ROWS)('Then $label is refused', ({ name, arm }) => {
      // Arrange
      const ctx = arm(createMemoryContext());
      const sut = moduleGitDir;

      // Act
      let result: unknown;
      try {
        sut(ctx, name);
        expect.unreachable();
      } catch (error) {
        result = (error as TsgitError).data;
      }

      // Assert
      expect(result).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'reach the git directory of a submodule',
        reason: 'the submodule name holds a byte that is not UTF-8',
      });
    });
  });
});

describe('Given a gitlink path that no working tree may hold', () => {
  describe('When it is asked whether its module is reached', () => {
    it('Then it throws INVALID_INDEX_ENTRY', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const sut = reachesModule;

      // Act
      let result: unknown;
      try {
        await sut(ctx, 'm', '../m' as FilePath);
        expect.unreachable();
      } catch (error) {
        result = (error as TsgitError).data;
      }

      // Assert
      expect(result).toEqual({
        code: 'INVALID_INDEX_ENTRY',
        offset: -1,
        reason: "'..' segment rejected",
      });
    });
  });
});

describe('Given a submodule name that has no path on this host', () => {
  describe('When something is checked out at its gitlink', () => {
    it('Then asking whether its module is reached is refused', async () => {
      // Arrange
      const ctx = withoutRawBytes(createMemoryContext());
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m/.git`, 'gitdir: x\n');
      const sut = reachesModule;

      // Act
      let result: unknown;
      try {
        await sut(ctx, 's\uDCE9', 'm' as FilePath);
        expect.unreachable();
      } catch (error) {
        result = (error as TsgitError).data;
      }

      // Assert
      expect(result).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'reach the git directory of a submodule',
        reason: 'the submodule name holds a byte that is not UTF-8',
      });
    });
  });

  describe('When nothing is checked out at its gitlink', () => {
    it('Then its module is not reached', async () => {
      // Arrange
      const ctx = withoutRawBytes(createMemoryContext());
      const sut = reachesModule;

      // Act
      const result = await sut(ctx, 's\uDCE9', 'm' as FilePath);

      // Assert
      expect(result).toBe(false);
    });
  });
});

describe('Given a submodule with a plain name and nothing checked out', () => {
  describe('When it is asked whether its module is reached', () => {
    it('Then it is', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const sut = reachesModule;

      // Act
      const result = await sut(ctx, 'm', 'm' as FilePath);

      // Assert
      expect(result).toBe(true);
    });
  });
});

describe('Given a name with no path on this host and nothing checked out', () => {
  describe('When the submodule context is derived', () => {
    it('Then there is none', async () => {
      // Arrange
      const ctx = withoutRawBytes(createMemoryContext());
      const sut = deriveSubmoduleContext;

      // Act
      const result = await sut(ctx, 's\uDCE9', 'm' as FilePath);

      // Assert
      expect(result).toBeUndefined();
    });
  });
});
