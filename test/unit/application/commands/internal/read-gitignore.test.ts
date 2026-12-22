import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  readGitignore,
  readGlobalExcludes,
  readInfoExclude,
} from '../../../../../src/application/commands/internal/read-gitignore.js';
import { __resetConfigCacheForTests } from '../../../../../src/application/primitives/config-read.js';
import {
  readGitignoreBlob,
  readSkippedGitignoreIds,
  skippedGitignoreIds,
} from '../../../../../src/application/primitives/internal/read-gitignore.js';
import { MAX_GITIGNORE_BYTES } from '../../../../../src/application/primitives/types.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { type IndexEntry, skipWorktreeEntry } from '../../../../../src/domain/git-index/index.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/object-id.js';

afterEach(() => __resetConfigCacheForTests());

const seed = async (homeDir?: string) => {
  const ctx = homeDir === undefined ? createMemoryContext() : createMemoryContext({ homeDir });
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  return ctx;
};

const expectError = async (fn: () => Promise<unknown>, code: string): Promise<TsgitError> => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe(code);
  return caught as TsgitError;
};

describe('readGitignore', () => {
  describe('Given a repository with no work tree', () => {
    describe('When read', () => {
      it('Then it refuses naming readGitignore', async () => {
        // Arrange
        const seeded = await seed();
        const { workDir: _workDir, ...bareLayout } = seeded.layout;
        const ctx = { ...seeded, layout: bareLayout };
        const sut = readGitignore;

        // Act
        const result = await expectError(() => sut(ctx, ''), 'WORK_TREE_REQUIRED');

        // Assert
        expect(result.data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'readGitignore' });
      });
    });
  });

  describe('Given no.gitignore at root', () => {
    describe('When read', () => {
      it('Then returns undefined', async () => {
        // Arrange
        const ctx = await seed();

        // Act + Assert
        expect(await readGitignore(ctx, '')).toBeUndefined();
      });
    });
  });

  describe('Given a present.gitignore at root', () => {
    describe('When read', () => {
      it('Then returns the parsed rules', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, '*.log\n!keep.log\n');

        // Act
        const result = await readGitignore(ctx, '');

        // Assert
        expect(result).toHaveLength(2);
        expect(result?.[0]?.pattern).toBe('*.log');
        expect(result?.[1]?.negated).toBe(true);
      });
    });
  });

  describe('Given a .gitignore in subdir', () => {
    describe('When read with dir="sub"', () => {
      it('Then returns the parsed rules', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.gitignore`, '*.tmp\n');

        // Act
        const result = await readGitignore(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toHaveLength(1);
        expect(result?.[0]?.pattern).toBe('*.tmp');
      });
    });
  });

  describe('Given a.gitignore over MAX_GITIGNORE_BYTES', () => {
    describe('When read', () => {
      it('Then throws GITIGNORE_FILE_TOO_LARGE with sanitized basename path + size + limit', async () => {
        // Arrange — generate content one byte over the cap.
        const ctx = await seed();
        const content = 'x'.repeat(MAX_GITIGNORE_BYTES + 1);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, content);

        // Act
        const err = await expectError(() => readGitignore(ctx, ''), 'GITIGNORE_FILE_TOO_LARGE');

        // Assert — error payload's path is the basename so the absolute
        // home-dir path doesn't leak into error logs.
        const data = err.data as { path: string; size: number; limit: number };
        expect(data.path).toBe('.gitignore');
        expect(data.size).toBe(MAX_GITIGNORE_BYTES + 1);
        expect(data.limit).toBe(MAX_GITIGNORE_BYTES);
      });
    });
  });

  describe('Given a.gitignore of exactly MAX_GITIGNORE_BYTES bytes (boundary)', () => {
    describe('When read', () => {
      it('Then accepts and the ruleset is the single x-glob rule', async () => {
        // Arrange
        const ctx = await seed();
        const content = 'x'.repeat(MAX_GITIGNORE_BYTES);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, content);

        // Act
        const result = await readGitignore(ctx, '');

        // Assert — the boundary-sized payload is parsed into a one-rule ruleset
        // (the body is the literal pattern `xx…x`). A bare `toBeDefined()` would
        // also pass if the parser returned `[]` — this assertion proves the
        // content actually round-tripped.
        expect(result).toHaveLength(1);
      });
    });
  });
});

describe('readInfoExclude', () => {
  describe('Given no.git/info/exclude', () => {
    describe('When read', () => {
      it('Then returns undefined', async () => {
        // Arrange
        const ctx = await seed();

        // Act + Assert
        expect(await readInfoExclude(ctx)).toBeUndefined();
      });
    });
  });

  describe('Given a present.git/info/exclude', () => {
    describe('When read', () => {
      it('Then returns the parsed rules', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, 'secret.txt\n');

        // Act
        const result = await readInfoExclude(ctx);

        // Assert
        expect(result).toHaveLength(1);
        expect(result?.[0]?.pattern).toBe('secret.txt');
      });
    });
  });
});

describe('readGlobalExcludes', () => {
  describe('Given a config guard that silently misses (no excludesFile to load)', () => {
    describe('When readGlobalExcludes runs', () => {
      it.each([
        { configBody: undefined, label: 'no core.excludesFile in config returns undefined' },
        {
          configBody: '[core]\n\texcludesFile = \n',
          label: 'core.excludesFile = "" (empty, feature-off) returns undefined',
        },
        {
          configBody: '[core]\n  excludesFile = ~/ignore\n',
          label:
            'core.excludesFile starting with `~/` but homeDir is undefined returns undefined (silent miss)',
        },
        {
          configBody: '[core]\n  excludesFile = ~\n',
          label:
            'core.excludesFile = "~" alone and homeDir is undefined returns undefined (silent miss — symmetric with the `~/...` case)',
        },
        {
          configBody: `[core]\n  excludesFile = ${'/repo'}\n`,
          label:
            'core.excludesFile = directory (non-regular file) returns undefined (defends against /dev/zero and friends)',
        },
      ])('Then $label', async ({ configBody }) => {
        // Arrange
        const ctx = await seed();
        if (configBody !== undefined) {
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, configBody);
        }

        // Act
        const result = await readGlobalExcludes(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given core.excludesFile = "" (empty, feature-off)', () => {
    describe('When readGlobalExcludes runs', () => {
      it('Then it never lstats the empty path', async () => {
        // Arrange — the memory adapter resolves lstat('') to the rootDir
        // directory, which masks a bare toBeUndefined() assertion. The
        // behavioral kill is that the empty path is short-circuited before
        // it can ever reach resolution.
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\texcludesFile = \n');
        const lstatSpy = vi.spyOn(ctx.fs, 'lstat');

        // Act
        await readGlobalExcludes(ctx);

        // Assert
        expect(lstatSpy).not.toHaveBeenCalledWith('');
      });
    });
  });

  describe('Given core.excludesFile = absolute path under the FS rootDir and the file exists', () => {
    describe('When read', () => {
      it('Then returns the parsed rules', async () => {
        // Arrange — memory FS contains paths under /repo only; we test absolute
        // path resolution by pointing inside the FS root.
        const ctx = await seed();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n  excludesFile = /repo/global-ignore\n',
        );
        await ctx.fs.writeUtf8('/repo/global-ignore', '*.swp\n');

        // Act
        const result = await readGlobalExcludes(ctx);

        // Assert
        expect(result).toHaveLength(1);
        expect(result?.[0]?.pattern).toBe('*.swp');
      });
    });
  });

  describe('Given core.excludesFile starting with `~/` and homeDir is set', () => {
    describe('When read', () => {
      it('Then ~ is expanded and the file loaded', async () => {
        // Arrange — homeDir is placed under the memory FS rootDir.
        const ctx = await seed('/repo/home');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n  excludesFile = ~/.config/git/ignore\n',
        );
        await ctx.fs.writeUtf8('/repo/home/.config/git/ignore', '*.bak\n');

        // Act
        const result = await readGlobalExcludes(ctx);

        // Assert
        expect(result).toHaveLength(1);
        expect(result?.[0]?.pattern).toBe('*.bak');
      });
    });
  });

  describe('Given a non-FILE_NOT_FOUND error from lstat', () => {
    describe('When read', () => {
      it('Then the error propagates (kills mutants that widen the FILE_NOT_FOUND swallow)', async () => {
        // Arrange — wrap lstat to throw a non-TsgitError, which must not
        // be silenced by the FILE_NOT_FOUND check.
        const ctx = await seed();
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat' || prop === 'tryLstat' || prop === 'lstatIfReachable') {
              return async () => {
                throw new Error('unexpected I/O failure');
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const hostileCtx = { ...ctx, fs: hostileFs };

        // Act / Assert
        let caught: unknown;
        try {
          await readGitignore(hostileCtx, '');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe('unexpected I/O failure');
      });
    });
  });

  describe('Given core.excludesFile = "~" alone and homeDir is set', () => {
    describe('When read', () => {
      it('Then resolves to the home directory itself', async () => {
        // Arrange — pathological but valid.
        const ctx = await seed('/repo/home-alone');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n  excludesFile = ~\n');
        await ctx.fs.writeUtf8('/repo/home-alone', 'global-rule\n');

        // Act
        const result = await readGlobalExcludes(ctx);

        // Assert — resolves to homeDir verbatim and reads the file there.
        expect(result).toHaveLength(1);
      });
    });
  });

  describe('Given lstat throws a TsgitError with a non-FILE_NOT_FOUND code', () => {
    describe('When read', () => {
      it('Then the error propagates (the swallow is FILE_NOT_FOUND-specific)', async () => {
        // Arrange — lstat throws a TsgitError whose code is NOT
        // FILE_NOT_FOUND. The loader's catch must only swallow
        // FILE_NOT_FOUND; the `err.data.code === 'FILE_NOT_FOUND'` check
        // mutated to `true` would silence this error and return undefined.
        const ctx = await seed();
        const permError = new TsgitError({ code: 'PERMISSION_DENIED', path: '/repo/.gitignore' });
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat' || prop === 'tryLstat' || prop === 'lstatIfReachable') {
              return async () => {
                throw permError;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const hostileCtx = { ...ctx, fs: hostileFs };

        // Act
        let caught: unknown;
        try {
          await readGitignore(hostileCtx, '');
        } catch (err) {
          caught = err;
        }

        // Assert — the PERMISSION_DENIED error escaped instead of being swallowed.
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given a present root .gitignore', () => {
    describe('When read with dir="" ', () => {
      it('Then it is loaded from `<workDir>/.gitignore` verbatim', async () => {
        // Arrange — pins the literal `/.gitignore` template segment of the
        // root-branch path. A StringLiteral mutant replacing the template
        // would point the loader at a bogus path and yield undefined.
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'build/\n');

        // Act
        const result = await readGitignore(ctx, '');

        // Assert — content proves the exact `<workDir>/.gitignore` path.
        expect(result).toHaveLength(1);
        expect(result?.[0]?.pattern).toBe('build/');
      });
    });
  });

  describe('Given core.excludesFile set with EXCLUDESFILE key casing', () => {
    describe('When read', () => {
      it('Then still picks it up (case-insensitive config keys)', async () => {
        // Arrange — git config keys are case-insensitive.
        const ctx = await seed();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n  EXCLUDESFILE = /repo/abs-path\n',
        );
        await ctx.fs.writeUtf8('/repo/abs-path', '*.tmp\n');

        // Act
        const result = await readGlobalExcludes(ctx);

        // Assert
        expect(result).toHaveLength(1);
      });
    });
  });
});

const BLOB_ID = '0123456789012345678901234567890123456789' as ObjectId;

const flagged = (path: string, mode: IndexEntry['mode'] = FILE_MODE.REGULAR): IndexEntry =>
  skipWorktreeEntry({ path: path as FilePath, id: BLOB_ID, mode });

const withFlags = (entry: IndexEntry, flags: Partial<IndexEntry['flags']>): IndexEntry => ({
  ...entry,
  flags: { ...entry.flags, ...flags },
});

const SKIPPED_ROWS: ReadonlyArray<{
  readonly title: string;
  readonly entry: IndexEntry;
  readonly included: boolean;
}> = [
  {
    title: 'a flagged stage-0 other/.gitignore',
    entry: flagged('other/.gitignore'),
    included: true,
  },
  { title: 'the flagged root .gitignore', entry: flagged('.gitignore'), included: true },
  { title: 'a flagged nested a/b/.gitignore', entry: flagged('a/b/.gitignore'), included: true },
  {
    title: 'an unflagged other/.gitignore',
    entry: withFlags(flagged('other/.gitignore'), { skipWorktree: false }),
    included: false,
  },
  {
    title: 'a flagged stage-2 other/.gitignore',
    entry: withFlags(flagged('other/.gitignore'), { stage: 2 }),
    included: false,
  },
  {
    title: 'a flagged gitlink at g/.gitignore',
    entry: flagged('g/.gitignore', FILE_MODE.GITLINK),
    included: false,
  },
  { title: 'a flagged x/foo.gitignore', entry: flagged('x/foo.gitignore'), included: false },
  { title: 'a flagged other/o2', entry: flagged('other/o2'), included: false },
];

describe('skippedGitignoreIds', () => {
  describe.each(SKIPPED_ROWS)('Given $title', ({ entry, included }) => {
    describe('When the ids are collected', () => {
      it(`Then it is ${included ? 'included' : 'excluded'}`, () => {
        // Arrange
        const entries = [entry];
        const sut = skippedGitignoreIds;

        // Act
        const result = sut(entries);

        // Assert
        expect([...result]).toEqual(included ? [[entry.path, BLOB_ID]] : []);
      });
    });
  });
});

describe('readGitignoreBlob', () => {
  const blobOf = (ctx: Awaited<ReturnType<typeof seed>>, text: string): Promise<ObjectId> =>
    writeObject(ctx, {
      type: 'blob',
      id: '' as ObjectId,
      content: new TextEncoder().encode(text),
    });

  describe('Given a blob above the size cap', () => {
    describe('When read', () => {
      it('Then it refuses with the size and the limit', async () => {
        // Arrange
        const ctx = await seed();
        const id = await blobOf(ctx, 'a'.repeat(MAX_GITIGNORE_BYTES + 1));

        const sut = readGitignoreBlob;

        // Act
        const result = await expectError(() => sut(ctx, id, {}), 'GITIGNORE_FILE_TOO_LARGE');

        // Assert
        expect(result.data).toEqual({
          code: 'GITIGNORE_FILE_TOO_LARGE',
          path: '.gitignore',
          size: MAX_GITIGNORE_BYTES + 1,
          limit: MAX_GITIGNORE_BYTES,
        });
      });
    });
  });

  describe('Given a blob of exactly the size cap', () => {
    describe('When read', () => {
      it('Then it gives the one rule it holds', async () => {
        // Arrange
        const ctx = await seed();
        const id = await blobOf(ctx, 'a'.repeat(MAX_GITIGNORE_BYTES));

        const sut = readGitignoreBlob;

        // Act
        const result = await sut(ctx, id, {});

        // Assert
        expect(result).toHaveLength(1);
      });
    });
  });

  describe('Given an id not in the store', () => {
    describe('When read', () => {
      it('Then it gives no rules', async () => {
        // Arrange
        const ctx = await seed();

        const sut = readGitignoreBlob;

        // Act
        const result = await sut(ctx, BLOB_ID, {});

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a blob holding one pattern', () => {
    describe('When read', () => {
      it('Then it gives that rule', async () => {
        // Arrange
        const ctx = await seed();
        const id = await blobOf(ctx, '*.tmp\n');

        const sut = readGitignoreBlob;

        // Act
        const result = await sut(ctx, id, {});

        // Assert
        expect(result).toHaveLength(1);
        expect(result?.[0]?.pattern).toBe('*.tmp');
      });
    });
  });
});

describe('readSkippedGitignoreIds', () => {
  describe('Given no index', () => {
    describe('When the ids are read', () => {
      it('Then there are none', async () => {
        // Arrange
        const ctx = await seed();
        const sut = readSkippedGitignoreIds;

        // Act
        const result = await sut(ctx);

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given an index read failing for another reason', () => {
    describe('When the ids are read', () => {
      it('Then the failure propagates', async () => {
        // Arrange
        const seeded = await seed();
        const failure = new Error('EIO');
        const fs = new Proxy(seeded.fs, {
          get(target, prop, receiver) {
            const member: unknown = Reflect.get(target, prop, receiver);
            if (typeof member !== 'function') return member;
            return (...args: unknown[]) => {
              if (typeof args[0] === 'string' && args[0].endsWith('/index')) throw failure;
              return Reflect.apply(member, target, args);
            };
          },
        });
        const sut = readSkippedGitignoreIds;

        // Act
        const result = sut({ ...seeded, fs });

        // Assert
        await expect(result).rejects.toBe(failure);
      });
    });
  });
});
