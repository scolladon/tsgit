import { describe, expect, it } from 'vitest';
import { add } from '../../../../../src/application/commands/add.js';
import {
  connectedRepository,
  createSubmoduleMover,
} from '../../../../../src/application/commands/internal/submodule-move.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { embedRepository, unmergeEntry, withSubmodule, workPath } from '../submodule-fixtures.js';

const SUB = 'sub' as FilePath;
const moduleDir = (ctx: Context): string => `${ctx.layout.gitDir}/modules/sub`;

type Arrange = (ctx: Context) => Promise<void>;

const asCommitted: Arrange = async () => {};

const withoutDotGit: Arrange = (ctx) => ctx.fs.rm(workPath(ctx, 'sub/.git'));

const emptied: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.rm(workPath(ctx, 'sub/u'));
};

const embedded: Arrange = (ctx) => embedRepository(ctx, 'sub', moduleDir(ctx));

const linkedToModule: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.symlink('../.git/modules/sub', workPath(ctx, 'sub/.git'));
};

const linkedToPointer: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.writeUtf8(workPath(ctx, 'pointer'), 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.symlink('../pointer', workPath(ctx, 'sub/.git'));
};

describe('connectedRepository', () => {
  describe.each([
    { given: 'a .git file that leads to a repository', arrange: asCommitted },
    { given: 'a .git link to a pointer file', arrange: linkedToPointer },
  ])('Given $given', ({ arrange }) => {
    describe('When connectedRepository', () => {
      it('Then it answers the repository behind the gitfile', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await arrange(ctx);
        const sut = connectedRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toMatchObject({ kind: 'repository', via: 'gitfile' });
        expect((await result?.context())?.layout.gitDir).toBe(moduleDir(ctx));
      });
    });
  });

  describe.each([
    { given: 'a directory without .git', arrange: withoutDotGit },
    { given: 'an empty directory', arrange: emptied },
    { given: 'a .git directory', arrange: embedded },
    { given: 'a .git link to the module directory', arrange: linkedToModule },
  ])('Given $given', ({ arrange }) => {
    describe('When connectedRepository', () => {
      it('Then it answers nothing', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await arrange(ctx);
        const sut = connectedRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a .git file that names nothing', () => {
    describe('When connectedRepository', () => {
      it('Then it throws GITFILE_NOT_A_REPOSITORY naming it', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(workPath(ctx, 'sub/.git'), 'gitdir: ../nowhere\n');
        const sut = connectedRepository;
        let caught: unknown;

        // Act
        try {
          await sut(ctx, SUB);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toMatchObject({
          code: 'GITFILE_NOT_A_REPOSITORY',
          path: 'sub/.git',
        });
      });
    });
  });
});

const gitmodulesRow = (name: string, path: string, extra = ''): string =>
  `[submodule "${name}"]\n\tpath = ${path}\n\turl = ../up\n${extra}`;

const move = (from: string, to: string) => ({
  from: from as FilePath,
  to: to as FilePath,
  repository: undefined,
});

/** A superproject holding `text` as its working `.gitmodules`, and the mover over it. */
const withMover = async (text: string, arrange: Arrange = asCommitted) => {
  const { ctx } = await withSubmodule();
  await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), text);
  await arrange(ctx);
  const warnings: Array<readonly [string, unknown]> = [];
  const logged: Context = {
    ...ctx,
    logger: { warn: (message, context) => void warnings.push([message, context]) },
  };
  const source = { workDir: ctx.layout.workDir as string, entries: (await readIndex(ctx)).entries };
  return { ctx, logged, warnings, source };
};

const gitmodulesText = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(workPath(ctx, '.gitmodules'));

const refusalData = async (call: () => Promise<unknown>): Promise<unknown> => {
  try {
    await call();
  } catch (error) {
    return error instanceof TsgitError ? error.data : error;
  }
  return expect.unreachable();
};

const lockedFor =
  (timeout: string): Arrange =>
  async (ctx) => {
    const config = `${ctx.layout.gitDir}/config`;
    const text = await ctx.fs.readUtf8(config);
    await ctx.fs.writeUtf8(config, `${text}[core]\n\tconfigLockTimeout = ${timeout}\n`);
    await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules.lock'), '');
  };

const EDIT_SKIPPED = '.gitmodules could not be edited and is left as it stands';

describe('createSubmoduleMover', () => {
  describe('Given a row for the path of the move', () => {
    describe('When it follows the move', () => {
      it('Then the path of the row is the new one and the file counts as edited', async () => {
        // Arrange
        const { ctx, logged, warnings, source } = await withMover(gitmodulesRow('one', 'sub'));
        const sut = createSubmoduleMover;

        // Act
        const result = sut(logged, source);
        await result.follow(move('sub', 'sub2'));

        // Assert
        expect(await gitmodulesText(ctx)).toBe(gitmodulesRow('one', 'sub2'));
        expect(result.editedGitmodules()).toBe(true);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given no working .gitmodules', () => {
    describe('When it follows the move', () => {
      it('Then nothing is written nor logged and it does not count as edited', async () => {
        // Arrange
        const staged: Arrange = async (ctx) => {
          await add(ctx, ['.gitmodules']);
          await ctx.fs.rm(workPath(ctx, '.gitmodules'));
        };
        const { ctx, logged, warnings, source } = await withMover(
          gitmodulesRow('one', 'sub'),
          staged,
        );
        const sut = createSubmoduleMover(logged, source);

        // Act
        await sut.follow(move('sub', 'sub2'));

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, '.gitmodules'))).toBe(false);
        expect(warnings).toEqual([]);
        expect(sut.editedGitmodules()).toBe(false);
      });
    });
  });

  describe('Given .gitmodules unmerged in the index', () => {
    describe('When it follows the move', () => {
      it('Then it throws GITMODULES_UNMERGED and leaves the file', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'sub');
        const conflicted: Arrange = async (ctx) => {
          await add(ctx, ['.gitmodules']);
          await unmergeEntry(ctx, '.gitmodules');
        };
        const { ctx, logged, source } = await withMover(text, conflicted);
        const sut = createSubmoduleMover(logged, source);

        // Act
        const result = await refusalData(() => sut.follow(move('sub', 'sub2')));

        // Assert
        expect(result).toEqual({ code: 'GITMODULES_UNMERGED' });
        expect(await gitmodulesText(ctx)).toBe(text);
      });
    });
  });

  describe('Given a bad update mode in another row', () => {
    describe('When it follows the move', () => {
      it('Then it throws INVALID_OPTION naming it and leaves the file', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'sub') + gitmodulesRow('x', 'x', '\tupdate = bogus\n');
        const { ctx, logged, source } = await withMover(text);
        const sut = createSubmoduleMover(logged, source);

        // Act
        const result = await refusalData(() => sut.follow(move('sub', 'sub2')));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.x.update',
          reason: "invalid value 'bogus'",
        });
        expect(await gitmodulesText(ctx)).toBe(text);
      });
    });
  });

  describe('Given no row for the path', () => {
    describe('When it follows the move', () => {
      it('Then one warning names it and it does not count as edited', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'elsewhere');
        const { ctx, logged, warnings, source } = await withMover(text);
        const sut = createSubmoduleMover(logged, source);

        // Act
        await sut.follow(move('sub', 'sub2'));

        // Assert
        expect(warnings).toEqual([
          ['.gitmodules has no section for the path of a moved submodule', { path: 'sub' }],
        ]);
        expect(await gitmodulesText(ctx)).toBe(text);
        expect(sut.editedGitmodules()).toBe(false);
      });
    });
  });

  describe('Given the lock of .gitmodules held', () => {
    describe('When it follows the move', () => {
      it('Then one warning tells of it and the file is left, not edited', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'sub');
        const { ctx, logged, warnings, source } = await withMover(text, lockedFor('0'));
        const sut = createSubmoduleMover(logged, source);

        // Act
        await sut.follow(move('sub', 'sub2'));

        // Assert
        expect(warnings).toEqual([
          [
            EDIT_SKIPPED,
            {
              error: expect.objectContaining({
                data: {
                  code: 'RESOURCE_LOCKED',
                  resource: 'config',
                  path: workPath(ctx, '.gitmodules.lock'),
                },
              }),
            },
          ],
        ]);
        expect(await gitmodulesText(ctx)).toBe(text);
        expect(sut.editedGitmodules()).toBe(false);
      });
    });
  });

  describe('Given the lock held and a lock wait that is no number', () => {
    describe('When it follows the move', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE', async () => {
        // Arrange
        const { logged, source } = await withMover(gitmodulesRow('one', 'sub'), lockedFor('abc'));
        const sut = createSubmoduleMover(logged, source);

        // Act
        const result = await refusalData(() => sut.follow(move('sub', 'sub2')));

        // Assert
        expect(result).toMatchObject({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'core.configlocktimeout',
        });
      });
    });
  });

  describe('Given .gitmodules emptied between the moves of two submodules it names', () => {
    describe('When it follows the second move', () => {
      it('Then the second path still counts as known', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'sub') + gitmodulesRow('two', 'other');
        const { ctx, logged, warnings, source } = await withMover(text);
        const sut = createSubmoduleMover(logged, source);
        await sut.follow(move('sub', 'sub2'));
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), '');

        // Act
        await sut.follow(move('other', 'other2'));

        // Assert
        expect(warnings).toEqual([]);
        expect(await gitmodulesText(ctx)).toBe('[submodule "two"]\n\tpath = other2\n');
      });
    });
  });
});

/** A populated submodule already renamed to `to`, with the mover and the move to follow. */
const renamedSubmodule = async (to: string, arrange: Arrange = asCommitted) => {
  const { ctx, logged, source } = await withMover(gitmodulesRow('one', 'sub'), arrange);
  const repository = await connectedRepository(ctx, SUB);
  await ctx.fs.mkdir(workPath(ctx, 'e/deep'));
  await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, to));
  return {
    ctx,
    mover: createSubmoduleMover(logged, source),
    move: { ...move('sub', to), repository },
  };
};

const moduleConfig = (ctx: Context): Promise<string> => ctx.fs.readUtf8(`${moduleDir(ctx)}/config`);

const pointerInside: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.writeUtf8(workPath(ctx, 'sub/ptr'), 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.symlink('ptr', workPath(ctx, 'sub/.git'));
};

describe('createSubmoduleMover over a connected repository', () => {
  describe('Given a populated submodule moved one level deeper', () => {
    describe('When it follows the move', () => {
      it('Then its .git file and core.worktree name the new place', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub');
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git'))).toBe(
          'gitdir: ../../.git/modules/sub\n',
        );
        expect(await moduleConfig(ctx)).toContain('worktree = ../../../e/sub');
      });
    });
  });

  describe('Given a .git that is a link to a pointer file', () => {
    describe('When it follows the move', () => {
      it('Then the pointer is written in the file and the link stays', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', pointerInside);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/ptr'))).toBe(
          'gitdir: ../../.git/modules/sub\n',
        );
        expect((await ctx.fs.lstat(workPath(ctx, 'e/sub/.git'))).isSymbolicLink).toBe(true);
      });
    });
  });

  describe('Given a .git link whose target lies outside the superproject', () => {
    describe('When it follows the move', () => {
      it('Then it throws PERMISSION_DENIED and writes no core.worktree', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub');
        const dotGit = workPath(ctx, 'e/sub/.git');
        await ctx.fs.rm(dotGit);
        await ctx.fs.symlink('../../../outside-pointer', dotGit);
        const config = await moduleConfig(ctx);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toMatchObject({ code: 'PERMISSION_DENIED' });
        expect(await moduleConfig(ctx)).toBe(config);
      });
    });
  });

  describe('Given a locked module config', () => {
    describe('When it follows the move', () => {
      it('Then it throws RESOURCE_LOCKED after .gitmodules and the .git file are written', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub');
        await ctx.fs.writeUtf8(`${moduleDir(ctx)}/config.lock`, '');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          `${await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`)}[core]\n\tconfigLockTimeout = 0\n`,
        );
        const config = await moduleConfig(ctx);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${moduleDir(ctx)}/config.lock`,
        });
        expect(await gitmodulesText(ctx)).toBe(gitmodulesRow('one', 'e/sub'));
        expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git'))).toBe(
          'gitdir: ../../.git/modules/sub\n',
        );
        expect(await moduleConfig(ctx)).toBe(config);
      });
    });
  });

  describe('Given a submodule whose .git is a directory', () => {
    describe('When it follows the move', () => {
      it('Then neither pointer is written', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', embedded);
        const config = await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git/config'));
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect((await ctx.fs.lstat(workPath(ctx, 'e/sub/.git'))).isDirectory).toBe(true);
        expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git/config'))).toBe(config);
      });
    });
  });
});

describe('createSubmoduleMover over a new place that does not exist', () => {
  describe('Given a new place missing two directories below a link', () => {
    describe('When it follows the move', () => {
      it('Then it makes them and both pointers climb from the real place', async () => {
        // Arrange
        const { ctx, logged, source } = await withMover(gitmodulesRow('one', 'sub'));
        await ctx.fs.mkdir(workPath(ctx, 'a/b'));
        await ctx.fs.symlink('a/b', workPath(ctx, 'lk'));
        const repository = await connectedRepository(ctx, SUB);
        const sut = createSubmoduleMover(logged, source);

        // Act
        await sut.follow({ ...move('sub', 'lk/zz/y'), repository });

        // Assert
        expect(await ctx.fs.readUtf8(workPath(ctx, 'a/b/zz/y/.git'))).toBe(
          'gitdir: ../../../../.git/modules/sub\n',
        );
        expect(await moduleConfig(ctx)).toContain('worktree = ../../../a/b/zz/y');
      });
    });
  });

  describe('Given a gitlink connected to no repository', () => {
    describe('When it follows the move', () => {
      it('Then no directory is made', async () => {
        // Arrange
        const { ctx, logged, source } = await withMover(gitmodulesRow('one', 'sub'));
        const sut = createSubmoduleMover(logged, source);

        // Act
        await sut.follow(move('sub', 'zz/y'));

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, 'zz'))).toBe(false);
      });
    });
  });
});
