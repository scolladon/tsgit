import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  absorbGitDirs,
  connectWorkTreeAndGitDir,
  gitfileCheckoutOf,
  gitlinkLocalModification,
  isEmptyDirectory,
  readableCheckout,
  validateSubmodulePath,
  writeThroughDotGit,
} from '../../../../../src/application/commands/internal/submodule-absorb.js';
import { status } from '../../../../../src/application/commands/status.js';
import { deriveGitlinkContext } from '../../../../../src/application/primitives/internal/submodule-context.js';
import { createLeadingPathScanner } from '../../../../../src/application/primitives/internal/symlinked-leading-path.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { MAX_GITMODULES_BYTES } from '../../../../../src/application/primitives/types.js';
import { permissionDenied } from '../../../../../src/domain/error.js';
import type { IndexEntry } from '../../../../../src/domain/git-index/index.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import { resolveWorktreePath } from '../../../../../src/domain/worktree/resolve-path.js';
import type { Context } from '../../../../../src/ports/context.js';
import { wrapFsValidator } from '../../../../../src/repository/wrap-fs-validator.js';
import { NO_WAIT, refusalOf } from '../../config-lock-fixtures.js';
import { seedIndex } from '../add-index-fixtures.js';
import {
  SUBMODULE_AUTHOR as AUTHOR,
  embedRepository as embed,
  unmergeEntry,
  withNestedSubmodule as withNested,
  withSubmodule,
  workPath,
} from '../submodule-fixtures.js';

const work = workPath;
const ROWS_SUB = [{ name: 'sub', path: 'sub' as FilePath, url: '../up' }];

const gitlinkEntry = async (ctx: Context, path: string): Promise<IndexEntry> => {
  const entry = (await readIndex(ctx)).entries.find((e) => e.path === path);
  if (entry === undefined) throw new Error(`no entry at ${path}`);
  return entry;
};

/** Replace `sub/.git` by a symbolic link to `target`, as written relative to `sub/`. */
const linkDotGitTo = async (ctx: Context, target: string): Promise<void> => {
  await ctx.fs.rm(work(ctx, 'sub/.git'));
  await ctx.fs.symlink(target, work(ctx, 'sub/.git'));
};

/** Move the submodule's repository beside it in the working tree and point `sub/.git` at it; the repository's new path. */
const repositoryLinkedFromBeside = async (ctx: Context): Promise<string> => {
  const beside = resolveWorktreePath(work(ctx, 'sub'), '../ext');
  await ctx.fs.rename(`${ctx.layout.gitDir}/modules/sub`, beside);
  await linkDotGitTo(ctx, '../ext');
  return beside;
};

/** Leave an empty directory in place of `sub/.git`, its repository gone. */
const dotGitAsEmptyDirectory = async (ctx: Context): Promise<void> => {
  await ctx.fs.rmRecursive(`${ctx.layout.gitDir}/modules/sub`);
  await ctx.fs.rm(work(ctx, 'sub/.git'));
  await ctx.fs.mkdir(work(ctx, 'sub/.git'));
};

const isSymbolicLink = async (ctx: Context, absolute: string): Promise<boolean> =>
  (await ctx.fs.lstat(absolute)).isSymbolicLink;

describe('validateSubmodulePath', () => {
  describe('Given a submodule path made of real directories', () => {
    describe('When it is validated', () => {
      it('Then it passes', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = validateSubmodulePath;

        // Act
        const result = await sut(ctx, createLeadingPathScanner(ctx), 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a submodule path that is itself a symbolic link', () => {
    describe('When it is validated', () => {
      it('Then it refuses with the path and no component', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rename(work(ctx, 'sub'), work(ctx, 'c'));
        await ctx.fs.symlink('c', work(ctx, 'sub'));
        const sut = validateSubmodulePath;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), 'sub' as FilePath),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'sub' });
      });
    });
  });

  describe('Given a submodule path whose leading directory is a symbolic link', () => {
    describe('When it is validated', () => {
      it('Then it refuses naming that component', async () => {
        // Arrange
        const { ctx } = await withSubmodule('a/sub', 'sub');
        await ctx.fs.rename(work(ctx, 'a'), work(ctx, 'c'));
        await ctx.fs.symlink('c', work(ctx, 'a'));
        const sut = validateSubmodulePath;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), 'a/sub' as FilePath),
        );

        // Assert
        expect(result).toEqual({
          code: 'SUBMODULE_PATH_IS_SYMLINK',
          path: 'a/sub',
          component: 'a',
        });
      });
    });
  });
});

describe('isEmptyDirectory', () => {
  describe('Given a directory holding nothing', () => {
    describe('When it is probed', () => {
      it('Then it is empty', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = isEmptyDirectory;

        // Act
        const result = await sut(ctx, work(ctx, 'e'));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a directory holding a file, a missing path and a regular file', () => {
    describe('When each is probed', () => {
      it('Then none is an empty directory', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'd/f'), 'f\n');
        const sut = isEmptyDirectory;

        // Act
        const result = await Promise.all([
          sut(ctx, work(ctx, 'd')),
          sut(ctx, work(ctx, 'missing')),
          sut(ctx, work(ctx, 'd/f')),
        ]);

        // Assert
        expect(result).toEqual([false, false, false]);
      });
    });
  });
});

describe('isEmptyDirectory over a listing that fails', () => {
  describe('Given a directory the file system refuses to list', () => {
    describe('When it is probed', () => {
      it('Then the refusal propagates', async () => {
        // Arrange
        const base = createMemoryContext();
        await init(base);
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            readdir: async () => {
              throw permissionDenied(workPath(base, 'd'));
            },
          },
        };
        const sut = isEmptyDirectory;

        // Act
        const result = await refusalOf(() => sut(ctx, workPath(base, 'd')));

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: workPath(base, 'd') });
      });
    });
  });
});

describe('gitfileCheckoutOf', () => {
  describe('Given a submodule reached through a gitfile', () => {
    describe('When its checkout is asked for', () => {
      it('Then the repository is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result?.kind).toBe('repository');
      });
    });
  });

  describe('Given a populated directory without any .git', () => {
    describe('When its checkout is asked for', () => {
      it('Then nothing is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a submodule carrying its repository in a .git directory', () => {
    describe('When its checkout is asked for', () => {
      it('Then nothing is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a .git file pointing at a module directory that does not exist', () => {
    describe('When its checkout is asked for', () => {
      it('Then it refuses as a gitfile that points to no valid repository', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/.git'), 'gitdir: ../.git/modules/nowhere\n');
        const sut = gitfileCheckoutOf;

        // Act
        const result = await refusalOf(() => sut(ctx, 'sub' as FilePath));

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe('Given a .git file that is not a pointer', () => {
    describe('When its checkout is asked for', () => {
      it('Then it refuses as a repository git cannot read', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/.git'), 'garbage\n');
        const sut = gitfileCheckoutOf;

        // Act
        const result = await refusalOf(() => sut(ctx, 'sub' as FilePath));

        // Assert
        expect(result).toEqual({ code: 'NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe('Given a nested submodule reached through a gitfile and named in the checkout', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then the repository is answered', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(fixture.ctx, 'sub' as FilePath);

        // Assert
        expect(result?.kind).toBe('repository');
      });
    });
  });

  describe('Given a nested submodule carrying its repository in a .git directory', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNested(fixture);
        await embed(fixture.ctx, 'sub/in', nested.layout.gitDir);
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(fixture.ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a nested submodule no .gitmodules row of the checkout names', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { named: false });
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(fixture.ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('gitfileCheckoutOf over nested gitlinks git never visits', () => {
  describe('Given a nested gitlink with no directory and one holding a plain directory', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then both are skipped and the repository is answered', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.mkdir(work(ctx, 'sub/in'));
        await ctx.fs.writeUtf8(work(ctx, 'sub/in/plain'), 'plain\n');
        const sut = gitfileCheckoutOf;

        // Act
        const populated = await sut(ctx, 'sub' as FilePath);
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        const missing = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(populated?.kind).toBe('repository');
        expect(missing?.kind).toBe('repository');
      });
    });
  });

  describe('Given a nested gitlink behind a leading directory that is a symbolic link', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered: git foreach fails on the link before looking inside', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { path: 'a/n' });
        const { ctx } = fixture;
        await ctx.fs.rename(work(ctx, 'sub/a'), work(ctx, 'sub/c'));
        await ctx.fs.symlink('c', work(ctx, 'sub/a'));
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a nested gitlink that is itself a symbolic link to its checkout', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered: git foreach fails on the link before looking inside', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        await ctx.fs.rename(work(ctx, 'sub/in'), work(ctx, 'sub/c'));
        await ctx.fs.symlink('c', work(ctx, 'sub/in'));
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a nested gitlink no .gitmodules row names, holding only an empty directory', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered: git names a gitlink before asking whether it is populated', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { named: false });
        const { ctx } = fixture;
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.mkdir(work(ctx, 'sub/in'));
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a regular file in place of a nested gitlink', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then it is skipped as unpopulated and the repository is answered', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.writeUtf8(work(ctx, 'sub/in'), 'plain\n');
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result?.kind).toBe('repository');
      });
    });
  });

  describe('Given a nested gitlink whose .git is a directory holding no repository', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then it is skipped as unpopulated and the repository is answered', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        await ctx.fs.rm(work(ctx, 'sub/in/.git'));
        await ctx.fs.mkdir(work(ctx, 'sub/in/.git'));
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result?.kind).toBe('repository');
      });
    });
  });

  describe('Given a submodule whose .git is a directory holding no repository', () => {
    describe('When its checkout is asked for', () => {
      it('Then nothing is answered and nothing refuses: git reads no gitfile from a directory', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await dotGitAsEmptyDirectory(ctx);
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a submodule whose .git is a link to its repository under .git/modules', () => {
    describe('When its checkout is asked for', () => {
      it('Then nothing is answered: a link to a directory is no gitfile', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await linkDotGitTo(ctx, '../.git/modules/sub');
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('absorbGitDirs', () => {
  describe('Given an embedded repository named in .gitmodules', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository moves under modules with a gitfile and core.worktree left behind', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const headBytes = await ctx.fs.readUtf8(work(ctx, 'sub/.git/HEAD'));
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(headBytes);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/sub\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`)).toContain(
          'worktree = ../../../sub',
        );
      });
    });
  });

  describe('Given an embedded repository no .gitmodules row names', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses before moving anything', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], []),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'sub' });
        expect((await ctx.fs.lstat(work(ctx, 'sub/.git'))).isDirectory).toBe(true);
      });
    });
  });

  describe('Given an embedded repository whose module name climbs into another module', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses naming the enclosing module and moves nothing', async () => {
        // Arrange
        const { ctx } = await withSubmodule('sub', 'a');
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/a`);
        const other = deriveGitlinkContext(
          ctx,
          `${ctx.layout.gitDir}/modules/a`,
          'other' as FilePath,
        );
        await init(other);
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(
            ctx,
            createLeadingPathScanner(ctx),
            ['sub' as FilePath],
            [{ name: 'a/b', path: 'sub' as FilePath, url: '../up' }],
          ),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b', inside: 'a' });
        expect((await ctx.fs.lstat(work(ctx, 'sub/.git'))).isDirectory).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/a/b`)).toBe(false);
      });
    });
  });

  describe('Given a gitfile submodule holding a nested embedded repository', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the nested repository moves under the submodule own modules directory', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNested(fixture);
        await embed(fixture.ctx, 'sub/in', nested.layout.gitDir);
        const { ctx } = fixture;
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        const moduleDir = `${ctx.layout.gitDir}/modules/sub/modules/in`;
        expect(await ctx.fs.exists(`${moduleDir}/HEAD`)).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/in/.git'))).toBe(
          'gitdir: ../../.git/modules/sub/modules/in\n',
        );
        expect(await ctx.fs.readUtf8(`${moduleDir}/config`)).toContain(
          'worktree = ../../../../../sub/in',
        );
      });
    });
  });

  describe('Given a nested embedded repository no .gitmodules row of the checkout names', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses naming the nested path', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNested(fixture, { named: false });
        await embed(fixture.ctx, 'sub/in', nested.layout.gitDir);
        const { ctx } = fixture;
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'in' });
      });
    });
  });

  describe('Given an embedded repository whose nested gitlink has no directory, then a plain one', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository moves and the nested gitlink is left alone each time', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { named: false });
        const { ctx } = fixture;
        const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
        await embed(ctx, 'sub', moduleDir);
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        const sut = absorbGitDirs;

        // Act
        const missing = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['sub' as FilePath],
          ROWS_SUB,
        );
        await embed(ctx, 'sub', moduleDir);
        await ctx.fs.mkdir(work(ctx, 'sub/in'));
        await ctx.fs.writeUtf8(work(ctx, 'sub/in/plain'), 'plain\n');
        const populated = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['sub' as FilePath],
          ROWS_SUB,
        );

        // Assert
        expect([missing, populated]).toEqual([undefined, undefined]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
      });
    });
  });

  describe('Given an embedded repository whose module name has a leading part that is no repository', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it moves under the nested module path', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/modules/grp/objects`);
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/modules/grp/refs`);
        const sut = absorbGitDirs;

        // Act
        await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['sub' as FilePath],
          [{ name: 'grp/sub', path: 'sub' as FilePath, url: '../up' }],
        );

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/grp/sub/HEAD`)).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe(
          'gitdir: ../.git/modules/grp/sub\n',
        );
      });
    });
  });

  describe('Given a gitlink with no directory and one with an empty directory', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then both are left alone', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rmRecursive(work(ctx, 'sub'));
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = absorbGitDirs;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['sub' as FilePath, 'e' as FilePath],
          [],
        );

        // Assert
        expect(result).toBeUndefined();
        expect(await ctx.fs.exists(work(ctx, 'e'))).toBe(true);
      });
    });
  });

  describe('Given a submodule using gitfiles throughout', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then nothing moves and the gitfile stays', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        const gitfile = await ctx.fs.readUtf8(work(ctx, 'sub/.git'));
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe(gitfile);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/modules/in/HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a submodule whose .git is a link to itself', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses where the gitfile goes and the link stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await linkDotGitTo(ctx, '.git');
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: work(ctx, 'sub/.git') });
        expect(await ctx.fs.readlink(work(ctx, 'sub/.git'))).toBe('.git');
      });
    });
  });

  describe('Given a submodule whose .git is a link to nothing', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it is left alone', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await linkDotGitTo(ctx, 'gone');
        const sut = absorbGitDirs;

        // Act
        const result = await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(result).toBeUndefined();
        expect(await ctx.fs.readlink(work(ctx, 'sub/.git'))).toBe('gone');
      });
    });
  });

  describe('Given a regular file in place of the submodule', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it is left alone', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rmRecursive(work(ctx, 'sub'));
        await ctx.fs.writeUtf8(work(ctx, 'sub'), 'plain\n');
        const sut = absorbGitDirs;

        // Act
        const result = await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(result).toBeUndefined();
        expect(await ctx.fs.readUtf8(work(ctx, 'sub'))).toBe('plain\n');
      });
    });
  });

  describe('Given a populated submodule path that is a symbolic link', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses the link before looking inside', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rename(work(ctx, 'sub'), work(ctx, 'c'));
        await ctx.fs.symlink('c', work(ctx, 'sub'));
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'sub' });
      });
    });
  });

  describe('Given a submodule whose .git is a link to a repository elsewhere in the working tree', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository the link leads to moves under modules and a gitfile replaces the link', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const beside = await repositoryLinkedFromBeside(ctx);
        const headBytes = await ctx.fs.readUtf8(`${beside}/HEAD`);
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(headBytes);
        expect(await ctx.fs.exists(beside)).toBe(false);
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/.git'))).toBe(false);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/sub\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`)).toContain(
          'worktree = ../../../sub',
        );
      });
    });
  });

  describe('Given a submodule whose .git is a link to its repository under .git/modules', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then nothing moves and the link stays: the repository already lies inside the git directory', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await linkDotGitTo(ctx, '../.git/modules/sub');
        const configBefore = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`);
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/.git'))).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`)).toBe(configBefore);
      });
    });
  });

  describe('Given a submodule whose .git is a directory holding no repository, named by no .gitmodules row', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses for the missing name and creates nothing', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await dotGitAsEmptyDirectory(ctx);
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], []),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'sub' });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub`)).toBe(false);
      });
    });
  });

  describe('Given a submodule whose .git is a directory holding no repository, named in .gitmodules', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the module directory is created and the gitfile write over the directory refuses, as git dies there', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await dotGitAsEmptyDirectory(ctx);
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: work(ctx, 'sub/.git') });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/config`)).toBe(false);
        expect((await ctx.fs.lstat(work(ctx, 'sub/.git'))).isDirectory).toBe(true);
      });
    });
  });

  describe('Given a gitfile submodule holding a nested gitlink behind a leading directory that is a symbolic link', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses naming the nested component, as git absorb-gitdirs dies inside the checkout', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { path: 'a/n' });
        const { ctx } = fixture;
        await ctx.fs.rename(work(ctx, 'sub/a'), work(ctx, 'sub/c'));
        await ctx.fs.symlink('c', work(ctx, 'sub/a'));
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'a/n', component: 'a' });
      });
    });
  });

  describe('Given an embedded submodule holding a nested gitlink that is itself a symbolic link', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the outer repository moves first and the nested link then refuses, in git order', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.rename(work(ctx, 'sub/in'), work(ctx, 'sub/c'));
        await ctx.fs.symlink('c', work(ctx, 'sub/in'));
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'in' });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/sub\n');
      });
    });
  });

  describe('Given a gitlink whose leading directory is a link to a directory lacking it', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it is skipped as unpopulated before the link is judged', async () => {
        // Arrange
        const { ctx } = await withSubmodule('a/sub', 'sub');
        await ctx.fs.rmRecursive(work(ctx, 'a/sub'));
        await ctx.fs.rename(work(ctx, 'a'), work(ctx, 'c'));
        await ctx.fs.symlink('c', work(ctx, 'a'));
        const sut = absorbGitDirs;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['a/sub' as FilePath],
          ROWS_SUB,
        );

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a submodule whose .git is a link to a work-tree link that leads into .git/modules', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then nothing moves: the chain resolves inside the git directory, where git leaves it', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.symlink('.git/modules/sub', work(ctx, 'lnk'));
        await linkDotGitTo(ctx, '../lnk');
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await isSymbolicLink(ctx, work(ctx, 'lnk'))).toBe(true);
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/.git'))).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a submodule whose .git is a link to a work-tree link that leads to a repository elsewhere', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository at the end of the chain moves and the intermediate link stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const beside = resolveWorktreePath(work(ctx, 'sub'), '../ext');
        await ctx.fs.rename(`${ctx.layout.gitDir}/modules/sub`, beside);
        await ctx.fs.symlink('ext', work(ctx, 'lnk'));
        await linkDotGitTo(ctx, '../lnk');
        const headBytes = await ctx.fs.readUtf8(`${beside}/HEAD`);
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(headBytes);
        expect(await ctx.fs.exists(beside)).toBe(false);
        expect(await isSymbolicLink(ctx, work(ctx, 'lnk'))).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/sub\n');
      });
    });
  });

  describe('Given a submodule whose .git is a directory holding no repository, named a/b while modules/a is a repository', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses naming the enclosing module before creating anything', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await dotGitAsEmptyDirectory(ctx);
        await init(deriveGitlinkContext(ctx, `${ctx.layout.gitDir}/modules/a`, 'a' as FilePath));
        const rows = [{ name: 'a/b', path: 'sub' as FilePath, url: '../up' }];
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], rows),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b', inside: 'a' });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/a/b`)).toBe(false);
      });
    });
  });

  describe('Given a submodule whose .git is a link to a repository spelled .gitx beside the git directory', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then nothing moves: git compares the real paths as bare prefixes', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const beside = `${ctx.layout.workDir}/.gitx`;
        await ctx.fs.rename(`${ctx.layout.gitDir}/modules/sub`, beside);
        await linkDotGitTo(ctx, '../.gitx');
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.exists(`${beside}/HEAD`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub`)).toBe(false);
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/.git'))).toBe(true);
      });
    });
  });

  describe('Given a submodule whose .git is a link leading nowhere', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it is left alone as unpopulated and the link stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await linkDotGitTo(ctx, '../nowhere');
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/.git'))).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a submodule whose .git is a link to a plain file', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses as a repository git cannot read, following the link to the file', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'hello'), 'hi\n');
        await linkDotGitTo(ctx, '../hello');
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB),
        );

        // Assert
        expect(result).toEqual({ code: 'NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });
  describe('Given an embedded repository whose name ends in a carriage return', () => {
    describe('When it is absorbed', () => {
      it('Then the repository has moved and the file it left refuses', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const rows = [{ name: 'a\r', path: 'sub' as FilePath, url: '../up' }];
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], rows),
        );

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/a\r/HEAD`)).toBe(true);
      });
    });
  });
  describe('Given a .git link to a repository beside the checkout', () => {
    describe('When it is absorbed with the link written through', () => {
      it('Then the link stays and the file is at the old place', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const beside = await repositoryLinkedFromBeside(ctx);
        const headBytes = await ctx.fs.readUtf8(`${beside}/HEAD`);
        const sut = absorbGitDirs;

        // Act
        await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['sub' as FilePath],
          ROWS_SUB,
          'write-through',
        );

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(headBytes);
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/.git'))).toBe(true);
        expect(await ctx.fs.readUtf8(beside)).toBe('gitdir: ../.git/modules/sub\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`)).toContain(
          'worktree = ../../../sub',
        );
      });
    });
  });

  describe('Given a nested .git link to a repository beside the nested checkout', () => {
    describe('When it is absorbed with the link written through', () => {
      it('Then the nested link stays and the file is at the old place', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNested(fixture);
        const { ctx } = fixture;
        const beside = work(ctx, 'sub/ext');
        await ctx.fs.rename(nested.layout.gitDir, beside);
        await ctx.fs.rm(work(ctx, 'sub/in/.git'));
        await ctx.fs.symlink('../ext', work(ctx, 'sub/in/.git'));
        const sut = absorbGitDirs;

        // Act
        await sut(
          ctx,
          createLeadingPathScanner(ctx),
          ['sub' as FilePath],
          ROWS_SUB,
          'write-through',
        );

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/modules/in/HEAD`)).toBe(true);
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/in/.git'))).toBe(true);
        expect(await ctx.fs.readUtf8(beside)).toBe('gitdir: ../../.git/modules/sub/modules/in\n');
      });
    });
    describe('When it is absorbed with no say about the link', () => {
      it('Then a gitfile replaces the nested link', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNested(fixture);
        const { ctx } = fixture;
        const beside = work(ctx, 'sub/ext');
        await ctx.fs.rename(nested.layout.gitDir, beside);
        await ctx.fs.rm(work(ctx, 'sub/in/.git'));
        await ctx.fs.symlink('../ext', work(ctx, 'sub/in/.git'));
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await isSymbolicLink(ctx, work(ctx, 'sub/in/.git'))).toBe(false);
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/in/.git'))).toBe(
          'gitdir: ../../.git/modules/sub/modules/in\n',
        );
        expect(await ctx.fs.exists(beside)).toBe(false);
      });
    });
  });

  describe('Given an embedded repository holding a nested embedded repository', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the file left is followed and both repositories move', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNested(fixture);
        const { ctx } = fixture;
        await embed(ctx, 'sub/in', nested.layout.gitDir);
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/sub\n');
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/in/.git'))).toBe(
          'gitdir: ../../.git/modules/sub/modules/in\n',
        );
      });
    });
  });
});

describe('connectWorkTreeAndGitDir', () => {
  describe('Given a module directory whose name ends in a line feed', () => {
    describe('When it is connected', () => {
      it('Then the pointer ends in one line feed', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const moduleDir = `${ctx.layout.gitDir}/modules/a\n`;
        await ctx.fs.mkdir(moduleDir);
        const sut = connectWorkTreeAndGitDir;

        // Act
        await sut(ctx, 'sub' as FilePath, moduleDir);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/a\n');
        expect(await ctx.fs.readUtf8(`${moduleDir}/config`)).toContain('worktree = ../../../sub');
      });
    });
  });
  describe('Given a checkout and a module directory reached through symbolic links', () => {
    describe('When it is connected', () => {
      it('Then both pointers name the real paths', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.mkdir(work(ctx, 'a/b'));
        await ctx.fs.symlink('a/b', work(ctx, 'lnk'));
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/modules/deep/er/m`);
        await ctx.fs.symlink('deep/er', `${ctx.layout.gitDir}/modules/alias`);
        const sut = connectWorkTreeAndGitDir;

        // Act
        await sut(ctx, 'lnk' as FilePath, `${ctx.layout.gitDir}/modules/alias/m`);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'a/b/.git'))).toBe(
          'gitdir: ../../.git/modules/deep/er/m\n',
        );
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/deep/er/m/config`)).toContain(
          'worktree = ../../../../../a/b',
        );
      });
    });
  });

  describe('Given a link chain longer than the followed limit', () => {
    describe('When it is connected', () => {
      it('Then the pointers are built from the paths as given', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.mkdir(work(ctx, 'a/b'));
        await ctx.fs.symlink('a/b', work(ctx, 'hop'));
        await ctx.fs.symlink('hop', work(ctx, 'mid'));
        await ctx.fs.symlink('mid', work(ctx, 'lnk'));
        const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
        const sut = connectWorkTreeAndGitDir;

        // Act
        await sut({ ...ctx, symlinkHopLimit: 1 }, 'lnk' as FilePath, moduleDir);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'a/b/.git'))).toBe('gitdir: ../.git/modules/sub\n');
        expect(await ctx.fs.readUtf8(`${moduleDir}/config`)).toContain('worktree = ../../../lnk');
      });
    });
  });
});

/** `ctx` with its work tree at the link `lk`, over a file system guarded by that spelling. */
const reachedThroughLink = async (ctx: Context): Promise<Context> => {
  await ctx.fs.mkdir(work(ctx, 'real'));
  await ctx.fs.symlink('real', work(ctx, 'lk'));
  const workDir = work(ctx, 'lk');
  return { ...ctx, fs: wrapFsValidator(ctx.fs, workDir), layout: { ...ctx.layout, workDir } };
};

describe('writeThroughDotGit', () => {
  describe('Given a work tree reached through a link and a plain .git file', () => {
    describe('When the pointer is written', () => {
      it('Then the .git file holds it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const linked = await reachedThroughLink(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'real/sub/.git'), 'gitdir: ../old\n');
        const sut = writeThroughDotGit;

        // Act
        await sut(linked, 'sub' as FilePath, 'gitdir: ../new\n');

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'real/sub/.git'))).toBe('gitdir: ../new\n');
      });
    });
  });
});

const MUTATIONS = new Set(['write', 'writeUtf8', 'writeExclusive', 'rename', 'mkdir', 'rm']);

/** A file system that refuses every write below `directory`. */
const refusingWritesBelow = (fs: Context['fs'], directory: string): Context['fs'] =>
  new Proxy(fs, {
    get: (target, property) => {
      const member = Reflect.get(target, property) as unknown;
      if (typeof member !== 'function') return member;
      return (...args: ReadonlyArray<unknown>): unknown => {
        const path = String(args[0]);
        if (MUTATIONS.has(String(property)) && path.startsWith(`${directory}/`)) {
          return Promise.reject(permissionDenied(path));
        }
        return member.apply(target, args);
      };
    },
  });

describe('connectWorkTreeAndGitDir with a file system for the repository', () => {
  describe('Given a file system for the repository', () => {
    describe('When it is connected', () => {
      it('Then core.worktree is written through it', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
        const confined = { ...ctx, fs: refusingWritesBelow(ctx.fs, moduleDir) };
        await ctx.fs.writeUtf8(`${moduleDir}/config`, '[core]\n\tbare = false\n');
        const sut = connectWorkTreeAndGitDir;

        // Act
        await sut(confined, 'sub' as FilePath, moduleDir, { fs: ctx.fs });

        // Assert
        expect(await ctx.fs.readUtf8(`${moduleDir}/config`)).toContain('worktree = ../../../sub');
      });
    });
  });
});

describe('connectWorkTreeAndGitDir over a config it cannot write', () => {
  const moduleConfigOf = async (ctx: Context, config: string): Promise<string> => {
    const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
    await ctx.fs.writeUtf8(`${moduleDir}/config`, config);
    return moduleDir;
  };

  describe('Given a bad lock timeout in the module alone', () => {
    describe('When it is connected', () => {
      it('Then the work tree is recorded', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const moduleDir = await moduleConfigOf(ctx, '[core]\n\tconfigLockTimeout = abc\n');
        const sut = connectWorkTreeAndGitDir;

        // Act
        await sut(ctx, 'sub' as FilePath, moduleDir);

        // Assert
        expect(await ctx.fs.readUtf8(`${moduleDir}/config`)).toContain('worktree = ../../../sub');
      });
    });
  });

  describe('Given a locked module config and no option', () => {
    describe('When it is connected', () => {
      it('Then it refuses the locked config', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, NO_WAIT);
        const moduleDir = await moduleConfigOf(ctx, '[core]\n\tbare = false\n');
        await ctx.fs.writeUtf8(`${moduleDir}/config.lock`, '');
        const sut = connectWorkTreeAndGitDir;

        // Act
        const result = await refusalOf(() => sut(ctx, 'sub' as FilePath, moduleDir));

        // Assert
        expect(result).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${moduleDir}/config.lock`,
        });
      });
    });
  });
});

describe('readableCheckout', () => {
  describe('Given a checkout leading to a repository', () => {
    describe('When it is read', () => {
      it('Then the repository is answered as reached through the gitfile', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = readableCheckout;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result?.via).toBe('gitfile');
      });
    });
  });

  describe('Given a checkout without any .git', () => {
    describe('When it is read', () => {
      it('Then nothing is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        const sut = readableCheckout;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('gitlinkLocalModification', () => {
  const childStatusSpy = () => vi.fn((child: Context) => status(child));

  describe('Given a gitlink whose directory is gone', () => {
    describe('When its local modification is judged', () => {
      it('Then it has vanished', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rmRecursive(work(ctx, 'sub'));
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatusSpy(),
        );

        // Assert
        expect(result).toBe('vanished');
      });
    });
  });

  describe('Given a regular file in place of the submodule', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified without consulting the checkout', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rmRecursive(work(ctx, 'sub'));
        await ctx.fs.writeUtf8(work(ctx, 'sub'), 'plain\n');
        const childStatus = childStatusSpy();
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatus,
        );

        // Assert
        expect(result).toBe('modified');
        expect(childStatus).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a submodule whose HEAD moved off the recorded commit', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified without consulting the checkout', async () => {
        // Arrange
        const { ctx, child } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/v'), 'v\n');
        await seedIndex(child, [
          { path: 'u', text: 'u\n' },
          { path: 'v', text: 'v\n' },
        ]);
        await commit(child, { message: 'advance', author: AUTHOR });
        const childStatus = childStatusSpy();
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatus,
        );

        // Assert
        expect(result).toBe('modified');
        expect(childStatus).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given an empty directory at the gitlink', () => {
    describe('When its local modification is judged', () => {
      it('Then it is clean', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rmRecursive(work(ctx, 'sub'));
        await ctx.fs.mkdir(work(ctx, 'sub'));
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatusSpy(),
        );

        // Assert
        expect(result).toBe('clean');
      });
    });
  });

  describe('Given a populated directory without any .git', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified without consulting the checkout', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        const childStatus = childStatusSpy();
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatus,
        );

        // Assert
        expect(result).toBe('modified');
        expect(childStatus).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a clean submodule reached through a gitfile', () => {
    describe('When its local modification is judged', () => {
      it('Then the checkout is consulted once and it is clean', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const childStatus = childStatusSpy();
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatus,
        );

        // Assert
        expect(result).toBe('clean');
        expect(childStatus).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a submodule holding an untracked file', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/stray'), 'stray\n');
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatusSpy(),
        );

        // Assert
        expect(result).toBe('modified');
      });
    });
  });

  describe('Given a submodule below a symlinked leading directory', () => {
    describe('When its local modification is judged', () => {
      it('Then it refuses naming the component', async () => {
        // Arrange
        const { ctx } = await withSubmodule('a/sub', 'sub');
        await ctx.fs.rename(work(ctx, 'a'), work(ctx, 'c'));
        await ctx.fs.symlink('c', work(ctx, 'a'));
        const sut = gitlinkLocalModification;

        // Act
        const result = await refusalOf(async () =>
          sut(
            ctx,
            createLeadingPathScanner(ctx),
            await gitlinkEntry(ctx, 'a/sub'),
            childStatusSpy(),
          ),
        );

        // Assert
        expect(result).toEqual({
          code: 'SUBMODULE_PATH_IS_SYMLINK',
          path: 'a/sub',
          component: 'a',
        });
      });
    });
  });

  describe('Given a skip-worktree gitlink whose HEAD moved', () => {
    describe('When its local modification is judged', () => {
      it('Then the moved HEAD is not counted and the clean checkout decides', async () => {
        // Arrange
        const { ctx, child } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/v'), 'v\n');
        await seedIndex(child, [
          { path: 'u', text: 'u\n' },
          { path: 'v', text: 'v\n' },
        ]);
        await commit(child, { message: 'advance', author: AUTHOR });
        const entry = await gitlinkEntry(ctx, 'sub');
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          { ...entry, flags: { ...entry.flags, skipWorktree: true } },
          childStatusSpy(),
        );

        // Assert
        expect(result).toBe('clean');
      });
    });
  });

  describe('Given an assume-valid gitlink whose HEAD moved', () => {
    describe('When its local modification is judged', () => {
      it('Then the moved HEAD is not counted and the clean checkout decides', async () => {
        // Arrange
        const { ctx, child } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/v'), 'v\n');
        await seedIndex(child, [
          { path: 'u', text: 'u\n' },
          { path: 'v', text: 'v\n' },
        ]);
        await commit(child, { message: 'advance', author: AUTHOR });
        const entry = await gitlinkEntry(ctx, 'sub');
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          { ...entry, flags: { ...entry.flags, assumeValid: true } },
          childStatusSpy(),
        );

        // Assert
        expect(result).toBe('clean');
      });
    });
  });

  describe('Given a submodule whose checkout holds an unmerged entry', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified', async () => {
        // Arrange
        const { ctx, child } = await withSubmodule();
        await unmergeEntry(child, 'u');
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatusSpy(),
        );

        // Assert
        expect(result).toBe('modified');
      });
    });
  });

  describe('Given a submodule whose checkout records an unnamed gitlink holding an empty directory', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified without consulting the checkout', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { named: false });
        const { ctx } = fixture;
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.mkdir(work(ctx, 'sub/in'));
        const childStatus = childStatusSpy();
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatus,
        );

        // Assert
        expect(result).toBe('modified');
        expect(childStatus).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a submodule whose .git is a link to its repository under .git/modules', () => {
    describe('When its local modification is judged', () => {
      it('Then it is modified without consulting the checkout: no gitfile is in use', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await linkDotGitTo(ctx, '../.git/modules/sub');
        const childStatus = childStatusSpy();
        const sut = gitlinkLocalModification;

        // Act
        const result = await sut(
          ctx,
          createLeadingPathScanner(ctx),
          await gitlinkEntry(ctx, 'sub'),
          childStatus,
        );

        // Assert
        expect(result).toBe('modified');
        expect(childStatus).not.toHaveBeenCalled();
      });
    });
  });
});

describe('gitfileCheckoutOf over the gitlinks a checkout records', () => {
  describe('Given a nested gitlink left unmerged in the checkout and named by no .gitmodules row', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered: git lists an unmerged gitlink and fails on its missing name', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { named: false });
        await unmergeEntry(fixture.child, 'in');
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(fixture.ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a checkout recording no gitlink beside a .gitmodules past the bound git reads', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then the repository is answered: no .gitmodules is read for a checkout with nothing to visit', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(work(ctx, 'sub/.gitmodules'), 'x'.repeat(MAX_GITMODULES_BYTES + 1));
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(ctx, 'sub' as FilePath);

        // Assert
        expect(result?.kind).toBe('repository');
      });
    });
  });

  describe('Given a nested gitlink whose path only another .gitmodules row names', () => {
    describe('When the outer checkout is asked for', () => {
      it('Then nothing is answered: the row must name the gitlink itself', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, {
          gitmodules: '[submodule "other"]\n\tpath = other\n\turl = ../up\n',
        });
        const sut = gitfileCheckoutOf;

        // Act
        const result = await sut(fixture.ctx, 'sub' as FilePath);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('absorbGitDirs over the rows and repositories git consults', () => {
  describe('Given an embedded repository and a .gitmodules whose first row names another path', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository moves under the name of its own row', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const sut = absorbGitDirs;
        const rows = [
          { name: 'other', path: 'other' as FilePath, url: '../up' },
          { name: 'sub', path: 'sub' as FilePath, url: '../up' },
        ];

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], rows);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/other`)).toBe(false);
      });
    });
  });

  describe('Given an embedded repository named without a slash while modules itself looks like a repository', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it moves under modules/<name>: only the leading parts before a slash are checked', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/modules/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/modules/objects`);
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/modules/refs`);
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/.git'))).toBe('gitdir: ../.git/modules/sub\n');
      });
    });
  });

  describe('Given a gitfile submodule using gitfiles throughout beside a nested .git directory holding no repository', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the nested directory is left alone: git absorbs nothing there', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture);
        const { ctx } = fixture;
        await ctx.fs.rm(work(ctx, 'sub/in/.git'));
        await ctx.fs.mkdir(work(ctx, 'sub/in/.git'));
        const sut = absorbGitDirs;

        // Act
        const result = await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(result).toBeUndefined();
        expect((await ctx.fs.lstat(work(ctx, 'sub/in/.git'))).isDirectory).toBe(true);
      });
    });
  });

  describe('Given an embedded repository holding a regular file where a nested gitlink is recorded', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository moves and the file is left alone', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNested(fixture, { named: false });
        const { ctx } = fixture;
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.writeUtf8(work(ctx, 'sub/in'), 'plain\n');
        const sut = absorbGitDirs;

        // Act
        const result = await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(result).toBeUndefined();
        expect(await ctx.fs.readUtf8(work(ctx, 'sub/in'))).toBe('plain\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
      });
    });
  });
});

const WORKTREES = 'sub/.git/worktrees';

describe('absorbGitDirs over a repository with linked worktrees', () => {
  describe.each([
    { given: 'a worktree', entry: 'w/gitdir', text: '/elsewhere/.git\n' },
    { given: 'a locked worktree', entry: 'w/locked', text: '' },
    { given: 'a file among the worktrees', entry: 'stray', text: '' },
  ])('Given $given', ({ entry, text }) => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses before its name is looked up and makes no directory', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.rmRecursive(`${ctx.layout.gitDir}/modules`);
        await ctx.fs.writeUtf8(work(ctx, `${WORKTREES}/${entry}`), text);
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], []),
        );

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_HAS_WORKTREES', path: 'sub' });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
        expect((await ctx.fs.lstat(work(ctx, 'sub/.git'))).isDirectory).toBe(true);
      });
    });
  });

  describe.each([
    {
      given: 'an empty worktrees directory',
      arrange: (ctx: Context) => ctx.fs.mkdir(work(ctx, WORKTREES)),
    },
    {
      given: 'a file named worktrees',
      arrange: (ctx: Context) => ctx.fs.writeUtf8(work(ctx, WORKTREES), ''),
    },
  ])('Given $given', ({ arrange }) => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then the repository moves', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await arrange(ctx);
        const sut = absorbGitDirs;

        // Act
        await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], ROWS_SUB);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
      });
    });
  });
});

describe('absorbGitDirs over rows git refuses', () => {
  describe('Given a row of another submodule with an update mode git refuses', () => {
    describe('When the matched gitlinks are absorbed', () => {
      it('Then it refuses and the repository stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embed(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const sut = absorbGitDirs;

        // Act
        const result = await refusalOf(() =>
          sut(
            ctx,
            createLeadingPathScanner(ctx),
            ['sub' as FilePath],
            [...ROWS_SUB, { name: 'b', update: '!x' }],
          ),
        );

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.b.update',
          reason: "invalid value '!x'",
        });
        expect((await ctx.fs.lstat(work(ctx, 'sub/.git'))).isDirectory).toBe(true);
      });
    });
  });
});
