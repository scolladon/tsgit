import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { createNodeContext } from '../../../../../src/adapters/node/node-adapter.js';
import { add } from '../../../../../src/application/commands/add.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  connectedRepository,
  createSubmoduleMover,
} from '../../../../../src/application/commands/internal/submodule-move.js';
import { deriveGitlinkContext } from '../../../../../src/application/primitives/internal/submodule-context.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { unsupportedOperation } from '../../../../../src/domain/error.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileSystem } from '../../../../../src/ports/file-system.js';
import { wrapFsValidator } from '../../../../../src/repository/wrap-fs-validator.js';
import { seedIndex } from '../add-index-fixtures.js';
import {
  embedRepository,
  recordGitlink,
  SUBMODULE_AUTHOR,
  unmergeEntry,
  withNestedSubmodule,
  withSubmodule,
  workPath,
} from '../submodule-fixtures.js';

const SUB = 'sub' as FilePath;
const SUB_IN = 'in' as FilePath;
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
const withMover = async (text: string, arrange: Arrange = asCommitted, on?: Context) => {
  const { ctx } = await withSubmodule('sub', 'sub', on);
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
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        await sut(move('sub', 'sub2'));

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, '.gitmodules'))).toBe(false);
        expect(warnings).toEqual([]);
        expect(mover.editedGitmodules()).toBe(false);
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
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(move('sub', 'sub2')));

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
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(move('sub', 'sub2')));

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
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        await sut(move('sub', 'sub2'));

        // Assert
        expect(warnings).toEqual([
          ['.gitmodules has no section for the path of a moved submodule', { path: 'sub' }],
        ]);
        expect(await gitmodulesText(ctx)).toBe(text);
        expect(mover.editedGitmodules()).toBe(false);
      });
    });
  });

  describe('Given no row for the path and a logger without a warning level', () => {
    describe('When it follows the move', () => {
      it('Then it goes on and does not count as edited', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'elsewhere');
        const { ctx, source } = await withMover(text);
        const mover = createSubmoduleMover({ ...ctx, logger: {} }, source);
        const sut = mover.follow;

        // Act
        await sut(move('sub', 'sub2'));

        // Assert
        expect(await gitmodulesText(ctx)).toBe(text);
        expect(mover.editedGitmodules()).toBe(false);
      });
    });
  });

  describe('Given the lock of .gitmodules held', () => {
    describe('When it follows the move', () => {
      it('Then one warning tells of it and the file is left, not edited', async () => {
        // Arrange
        const text = gitmodulesRow('one', 'sub');
        const { ctx, logged, warnings, source } = await withMover(text, lockedFor('0'));
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        await sut(move('sub', 'sub2'));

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
        expect(mover.editedGitmodules()).toBe(false);
      });
    });
  });

  describe('Given the lock held and a lock wait that is no number', () => {
    describe('When it follows the move', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE', async () => {
        // Arrange
        const { logged, source } = await withMover(gitmodulesRow('one', 'sub'), lockedFor('abc'));
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(move('sub', 'sub2')));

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
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;
        await sut(move('sub', 'sub2'));
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), '');

        // Act
        await sut(move('other', 'other2'));

        // Assert
        expect(warnings).toEqual([]);
        expect(await gitmodulesText(ctx)).toBe('[submodule "two"]\n\tpath = other2\n');
      });
    });
  });
});

/** A populated submodule already renamed to `to`, with the mover and the move to follow. */
const renamedSubmodule = async (
  to: string,
  arrange: Arrange = asCommitted,
  reach: Reach = asMounted,
  on?: Context,
) => {
  const text = gitmodulesRow('one', 'sub');
  const { ctx, logged, source, warnings } = await withMover(text, arrange, on);
  const repository = await connectedRepository(ctx, SUB);
  await ctx.fs.mkdir(workPath(ctx, 'e/deep'));
  await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, to));
  return {
    ctx,
    warnings,
    mover: createSubmoduleMover({ ...logged, fs: reach(ctx) }, source),
    move: { ...move('sub', to), repository },
  };
};

type Reach = (ctx: Context) => FileSystem;

const asMounted: Reach = ({ fs }) => fs;

/** Judges a path before the adapter does, as the facade makes every file system. */
const guarded: Reach = ({ fs, layout }) => wrapFsValidator(fs, layout.workDir as string);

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

  describe.each([
    { given: 'a file system that keeps to its root', reach: asMounted },
    { given: 'a file system guarded in front of the adapter', reach: guarded },
  ])('Given a .git link that leads outside the superproject and $given', ({ reach }) => {
    describe('When it follows the move', () => {
      it('Then it throws PERMISSION_DENIED naming .git and writes no core.worktree', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', asCommitted, reach);
        const dotGit = workPath(ctx, 'e/sub/.git');
        await ctx.fs.rm(dotGit);
        await ctx.fs.symlink('../../../outside-pointer', dotGit);
        const config = await moduleConfig(ctx);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: dotGit });
        expect(await moduleConfig(ctx)).toBe(config);
      });
    });
  });

  describe('Given a .git link whose pointer file the disk has no room for', () => {
    describe('When it follows the move', () => {
      it('Then it throws the fault as the file system reports it', async () => {
        // Arrange
        const full = unsupportedOperation('filesystem', 'no space left on device');
        const withoutRoom: Reach = (ctx) =>
          Object.assign(guarded(ctx), {
            write: async (file: string, bytes: Uint8Array): Promise<void> => {
              if (file === workPath(ctx, 'e/sub/ptr')) throw full;
              await ctx.fs.write(file, bytes);
            },
          });
        const { mover, move: moved } = await renamedSubmodule('e/sub', pointerInside, withoutRoom);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toEqual(full.data);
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
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        await sut({ ...move('sub', 'lk/zz/y'), repository });

        // Assert
        expect(await ctx.fs.readUtf8(workPath(ctx, 'a/b/zz/y/.git'))).toBe(
          'gitdir: ../../../../.git/modules/sub\n',
        );
        expect(await moduleConfig(ctx)).toContain('worktree = ../../../a/b/zz/y');
      });
    });
  });

  describe('Given a .git file that names a repository in its own checkout', () => {
    describe('When it follows the move', () => {
      it('Then the named directory is made again with a config that names the new place', async () => {
        // Arrange
        const insideCheckout: Arrange = async (ctx) => {
          await ctx.fs.rename(moduleDir(ctx), workPath(ctx, 'sub/own'));
          await ctx.fs.writeUtf8(workPath(ctx, 'sub/.git'), 'gitdir: own\n');
        };
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', insideCheckout);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git'))).toBe('gitdir: ../../sub/own\n');
        expect((await ctx.fs.readdir(workPath(ctx, 'sub/own'))).map(({ name }) => name)).toEqual([
          'config',
        ]);
        expect(await ctx.fs.readUtf8(workPath(ctx, 'sub/own/config'))).toBe(
          '[core]\n\tworktree = ../../e/sub\n',
        );
      });
    });
  });

  describe('Given a gitlink connected to no repository', () => {
    describe('When it follows the move', () => {
      it('Then no directory is made', async () => {
        // Arrange
        const { ctx, logged, source } = await withMover(gitmodulesRow('one', 'sub'));
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        await sut(move('sub', 'zz/y'));

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, 'zz'))).toBe(false);
      });
    });
  });
});

type NestedOptions = Parameters<typeof withNestedSubmodule>[1];

const childOf = (ctx: Context): Context => deriveGitlinkContext(ctx, moduleDir(ctx), SUB);

/** Sets the url that makes the submodule called `name` of `repository` active. */
const activate = async (repository: Context, name: string): Promise<void> => {
  const config = `${repository.layout.gitDir}/config`;
  const text = await repository.fs.readUtf8(config);
  await repository.fs.writeUtf8(config, `${text}[submodule "${name}"]\n\turl = ../up\n`);
};

/** `sub` holds the nested submodule `in`, active unless `arrange` says otherwise. */
const holdingNested =
  (options?: NestedOptions, arrange: Arrange = async () => {}): Arrange =>
  async (ctx) => {
    const child = childOf(ctx);
    await withNestedSubmodule({ ctx, child }, options);
    await arrange(ctx);
  };

const activeNested = (options?: NestedOptions, arrange: Arrange = asCommitted): Arrange =>
  holdingNested(options, async (ctx) => {
    await activate(childOf(ctx), 'in');
    await arrange(ctx);
  });

/** A submodule `in`, active, inside the nested submodule `in` of `sub`. */
const addThirdLevel: Arrange = async (ctx) => {
  const nested = deriveGitlinkContext(
    childOf(ctx),
    `${moduleDir(ctx)}/modules/in`,
    'in' as FilePath,
  );
  const deepest = deriveGitlinkContext(nested, `${moduleDir(ctx)}/modules/in/modules/in`, SUB_IN);
  await init(deepest);
  await ctx.fs.writeUtf8(
    workPath(ctx, 'sub/in/in/.git'),
    'gitdir: ../../../.git/modules/sub/modules/in/modules/in\n',
  );
  await ctx.fs.writeUtf8(workPath(ctx, 'sub/in/in/w'), 'w\n');
  await seedIndex(deepest, [{ path: 'w', text: 'w\n' }]);
  const { id } = await commit(deepest, { message: 'deepest', author: SUBMODULE_AUTHOR });
  const gitmodules = gitmodulesRow('in', 'in');
  await ctx.fs.writeUtf8(workPath(ctx, 'sub/in/.gitmodules'), gitmodules);
  await recordGitlink(nested, 'in', id, [
    { path: 'w', text: 'w\n' },
    { path: '.gitmodules', text: gitmodules },
  ]);
  await activate(nested, 'in');
};

/** `sub` holds the nested submodule `outer/in`, active, its directory in `modules/outer/in`. */
const slashNested = (arrange: Arrange = asCommitted): Arrange =>
  holdingNested({ path: 'outer/in' }, async (ctx) => {
    await activate(childOf(ctx), 'outer/in');
    await arrange(ctx);
  });

/** A repository at the leading part of the name `outer/in`. */
const repositoryAtLeadingPart: Arrange = async (ctx) => {
  const leading = `${moduleDir(ctx)}/modules/outer`;
  await init(deriveGitlinkContext(childOf(ctx), leading, 'other' as FilePath));
};

const slashModuleConfig = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${moduleDir(ctx)}/modules/outer/in/config`);

const nestedDotGit = (ctx: Context, at = 'e/sub/in'): Promise<string> =>
  ctx.fs.readUtf8(workPath(ctx, `${at}/.git`));

const nestedModuleConfig = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${moduleDir(ctx)}/modules/in/config`);

const DEEPER_POINTER = 'gitdir: ../../../.git/modules/sub/modules/in\n';
const OLD_POINTER = 'gitdir: ../../.git/modules/sub/modules/in\n';
const DEEPER_WORKTREE = 'worktree = ../../../../../e/sub/in';

/** A file system that refuses a second write of the file at `name`. */
const writingOnce = (ctx: Context, name: string): Context['fs'] => {
  const refused = workPath(ctx, name);
  let written = false;
  return new Proxy(ctx.fs, {
    get: (fs, property) => {
      if (property !== 'write') return Reflect.get(fs, property);
      return async (path: string, data: Uint8Array): Promise<void> => {
        if (path === refused && written) throw new Error(`written twice: ${name}`);
        written ||= path === refused;
        await fs.write(path, data);
      };
    },
  });
};

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const onDisk = async (): Promise<Context> => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-submodule-move-')));
  tempRoots.push(root);
  const workDir = path.posix.join(root, 'super');
  await mkdir(workDir);
  return createNodeContext({ workDir });
};

/** What each adapter answers for a write right beneath a file. */
const WRITES_BENEATH_A_FILE = [
  { adapter: 'node', superproject: onDisk, code: 'FILE_EXISTS' },
  { adapter: 'memory', superproject: async () => createMemoryContext(), code: 'NOT_A_DIRECTORY' },
];

describe('createSubmoduleMover over nested submodules', () => {
  describe('Given an active nested submodule', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then both pointers of the nested one name the new place', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', activeNested());
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedDotGit(ctx)).toBe(DEEPER_POINTER);
        expect(await nestedModuleConfig(ctx)).toContain(DEEPER_WORKTREE);
      });
    });
  });

  describe('Given three levels of submodules', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then the pointers of the third one name the new place too', async () => {
        // Arrange
        const arrange = activeNested(undefined, addThirdLevel);
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedDotGit(ctx, 'e/sub/in/in')).toBe(
          'gitdir: ../../../../.git/modules/sub/modules/in/modules/in\n',
        );
        expect(await ctx.fs.readUtf8(`${moduleDir(ctx)}/modules/in/modules/in/config`)).toContain(
          'worktree = ../../../../../../../e/sub/in/in',
        );
      });
    });
  });

  describe('Given a nested submodule that is not active', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then its .git file is as it was', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', holdingNested());
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedDotGit(ctx)).toBe(OLD_POINTER);
      });
    });
  });

  describe('Given a nested submodule without a row', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then its .git file is as it was and nothing is warned of', async () => {
        // Arrange
        const arrange = activeNested({ named: false });
        const { ctx, mover, move: moved, warnings } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedDotGit(ctx)).toBe(OLD_POINTER);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given a bad update mode in the nested .gitmodules', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then it throws INVALID_OPTION naming it and leaves the nested .git file', async () => {
        // Arrange
        const gitmodules = gitmodulesRow('in', 'in', '\tupdate = bogus\n');
        const arrange = activeNested({ gitmodules });
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.in.update',
          reason: "invalid value 'bogus'",
        });
        expect(await nestedDotGit(ctx)).toBe(OLD_POINTER);
      });
    });
  });

  describe('Given a repository with no gitlink and a bad update mode in its .gitmodules', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then the .gitmodules is not judged', async () => {
        // Arrange
        const arrange: Arrange = (ctx) =>
          ctx.fs.writeUtf8(
            workPath(ctx, 'sub/.gitmodules'),
            gitmodulesRow('x', 'x', '\tupdate = bogus\n'),
          );
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git'))).toBe(
          'gitdir: ../../.git/modules/sub\n',
        );
      });
    });
  });

  describe('Given a nested submodule whose directory is gone', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then the directory is made again with its .git file', async () => {
        // Arrange
        const gone: Arrange = (ctx) => ctx.fs.rmRecursive(workPath(ctx, 'sub/in'));
        const arrange = activeNested(undefined, gone);
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect((await ctx.fs.lstat(workPath(ctx, 'e/sub/in'))).isDirectory).toBe(true);
        expect(await nestedDotGit(ctx)).toBe(DEEPER_POINTER);
      });
    });
  });

  describe.each(WRITES_BENEATH_A_FILE)(
    'Given a file in the place of an active nested submodule on the $adapter adapter',
    ({ superproject, code }) => {
      describe('When the outer one moves one level deeper', () => {
        it(`Then it throws ${code} naming the nested .git once the outer one is connected`, async () => {
          // Arrange
          const occupied = activeNested(undefined, async (ctx) => {
            await ctx.fs.rmRecursive(workPath(ctx, 'sub/in'));
            await ctx.fs.writeUtf8(workPath(ctx, 'sub/in'), 'f\n');
          });
          const {
            ctx,
            mover,
            move: moved,
          } = await renamedSubmodule('e/sub', occupied, asMounted, await superproject());
          const nestedConfig = await nestedModuleConfig(ctx);
          const sut = mover.follow;

          // Act
          const result = await refusalData(() => sut(moved));

          // Assert
          expect(result).toEqual({ code, path: workPath(ctx, 'e/sub/in/.git') });
          expect(await gitmodulesText(ctx)).toBe(gitmodulesRow('one', 'e/sub'));
          expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/.git'))).toBe(
            'gitdir: ../../.git/modules/sub\n',
          );
          expect(await moduleConfig(ctx)).toContain('worktree = ../../../e/sub');
          expect(await ctx.fs.readUtf8(workPath(ctx, 'e/sub/in'))).toBe('f\n');
          expect(await nestedModuleConfig(ctx)).toBe(nestedConfig);
        });
      });
    },
  );

  describe.each([
    { given: 'its path is a link', at: 'e/sub/in', target: '../../../outside' },
    { given: 'its path is a link to a missing place', at: 'e/sub/in', target: '../../../nowhere' },
    {
      given: 'its module directory is a link',
      at: '.git/modules/sub/modules/in',
      target: '../../../../../outside',
    },
  ])('Given a nested submodule that leads out of the work tree and $given', ({ at, target }) => {
    describe('When it follows the move on the memory adapter', () => {
      it('Then it throws PERMISSION_DENIED', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', activeNested());
        await ctx.fs.rmRecursive(workPath(ctx, at));
        await ctx.fs.symlink(target, workPath(ctx, at));
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toMatchObject({ code: 'PERMISSION_DENIED' });
      });
    });
  });

  describe('Given a nested submodule never cloned', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then its module directory holds a config alone and the visit stops there', async () => {
        // Arrange
        const neverCloned: Arrange = async (ctx) => {
          await ctx.fs.rm(workPath(ctx, 'sub/in/.git'));
          await ctx.fs.rm(workPath(ctx, 'sub/in/w'));
          await ctx.fs.rmRecursive(`${moduleDir(ctx)}/modules/in`);
        };
        const arrange = activeNested(undefined, neverCloned);
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        const entries = await ctx.fs.readdir(`${moduleDir(ctx)}/modules/in`);
        expect(entries.map((entry) => entry.name)).toEqual(['config']);
        expect(await nestedModuleConfig(ctx)).toBe(`[core]\n\t${DEEPER_WORKTREE}\n`);
        expect(await nestedDotGit(ctx)).toBe(DEEPER_POINTER);
      });
    });
  });

  describe('Given a nested submodule missing two directories, moved beyond a link', () => {
    describe('When it follows the move', () => {
      it('Then both pointers of the nested one climb from the real place', async () => {
        // Arrange
        const arrange = holdingNested({ path: 'd/in' }, async (ctx) => {
          await activate(childOf(ctx), 'd/in');
          await ctx.fs.rmRecursive(workPath(ctx, 'sub/d'));
        });
        const { ctx, logged, source } = await withMover(gitmodulesRow('one', 'sub'), arrange);
        await ctx.fs.mkdir(workPath(ctx, 'a/b'));
        await ctx.fs.symlink('a/b', workPath(ctx, 'lk'));
        const repository = await connectedRepository(ctx, SUB);
        await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, 'a/b/sub'));
        const mover = createSubmoduleMover(logged, source);
        const sut = mover.follow;

        // Act
        await sut({ ...move('sub', 'lk/sub'), repository });

        // Assert
        expect(await nestedDotGit(ctx, 'a/b/sub/d/in')).toBe(
          'gitdir: ../../../../../.git/modules/sub/modules/d/in\n',
        );
        expect(await ctx.fs.readUtf8(`${moduleDir(ctx)}/modules/d/in/config`)).toContain(
          'worktree = ../../../../../../a/b/sub/d/in',
        );
      });
    });
  });

  describe('Given a nested submodule whose module directory lies inside another one', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then it throws SUBMODULE_GIT_DIR_NESTED naming both and the nested pointers are as they were', async () => {
        // Arrange
        const arrange = slashNested(repositoryAtLeadingPart);
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const config = await slashModuleConfig(ctx);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toEqual({
          code: 'SUBMODULE_GIT_DIR_NESTED',
          name: 'outer/in',
          inside: 'outer',
        });
        expect(await nestedDotGit(ctx, 'e/sub/outer/in')).toBe(
          'gitdir: ../../../.git/modules/sub/modules/outer/in\n',
        );
        expect(await slashModuleConfig(ctx)).toBe(config);
      });
    });
  });

  describe('Given a nested submodule inside another one, both its directories gone', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then it refuses and makes neither directory', async () => {
        // Arrange
        const arrange = slashNested(async (ctx) => {
          await repositoryAtLeadingPart(ctx);
          await ctx.fs.rmRecursive(workPath(ctx, 'sub/outer'));
          await ctx.fs.rmRecursive(`${moduleDir(ctx)}/modules/outer/in`);
        });
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        const result = await refusalData(() => sut(moved));

        // Assert
        expect(result).toEqual({
          code: 'SUBMODULE_GIT_DIR_NESTED',
          name: 'outer/in',
          inside: 'outer',
        });
        expect(await ctx.fs.exists(workPath(ctx, 'e/sub/outer'))).toBe(false);
        expect(await ctx.fs.exists(`${moduleDir(ctx)}/modules/outer/in`)).toBe(false);
      });
    });
  });

  describe('Given a nested name with a slash and no repository at its leading part', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then both pointers of the nested one name the new place', async () => {
        // Arrange
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', slashNested());
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedDotGit(ctx, 'e/sub/outer/in')).toBe(
          'gitdir: ../../../../.git/modules/sub/modules/outer/in\n',
        );
        expect(await slashModuleConfig(ctx)).toContain(
          'worktree = ../../../../../../e/sub/outer/in',
        );
      });
    });
  });

  describe('Given an unmerged nested gitlink', () => {
    describe('When it follows the move', () => {
      it('Then its .git file is written once', async () => {
        // Arrange
        const arrange = activeNested(undefined, (ctx) => unmergeEntry(childOf(ctx), 'in'));
        const { ctx, logged, source } = await withMover(gitmodulesRow('one', 'sub'), arrange);
        const guarded: Context = { ...logged, fs: writingOnce(logged, 'e/sub/in/.git') };
        const repository = await connectedRepository(guarded, SUB);
        await ctx.fs.mkdir(workPath(ctx, 'e'));
        await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, 'e/sub'));
        const mover = createSubmoduleMover(guarded, source);
        const sut = mover.follow;

        // Act
        await sut({ ...move('sub', 'e/sub'), repository });

        // Assert
        expect(await nestedDotGit(ctx)).toBe(DEEPER_POINTER);
      });
    });
  });

  describe('Given a lock wait that is no number in the config of the moved submodule', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then the nested one is connected all the same', async () => {
        // Arrange
        const arrange = activeNested(undefined, async (ctx) => {
          const config = `${moduleDir(ctx)}/config`;
          const text = await ctx.fs.readUtf8(config);
          await ctx.fs.writeUtf8(config, `${text}[core]\n\tconfigLockTimeout = abc\n`);
        });
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedModuleConfig(ctx)).toContain(DEEPER_WORKTREE);
      });
    });
  });

  describe('Given a nested module directory without a HEAD', () => {
    describe('When the outer one moves one level deeper', () => {
      it('Then what its index records is not visited', async () => {
        // Arrange
        const arrange = activeNested(undefined, async (ctx) => {
          await addThirdLevel(ctx);
          await ctx.fs.rm(`${moduleDir(ctx)}/modules/in/HEAD`);
        });
        const { ctx, mover, move: moved } = await renamedSubmodule('e/sub', arrange);
        const sut = mover.follow;

        // Act
        await sut(moved);

        // Assert
        expect(await nestedDotGit(ctx)).toBe(DEEPER_POINTER);
        expect(await nestedDotGit(ctx, 'e/sub/in/in')).toBe(
          'gitdir: ../../../.git/modules/sub/modules/in/modules/in\n',
        );
      });
    });
  });
});
