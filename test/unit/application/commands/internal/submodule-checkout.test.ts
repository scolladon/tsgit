import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../../../../src/adapters/node/node-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  checkedOutRepository,
  inRecordedWorkTree,
  recordWorkTree,
} from '../../../../../src/application/commands/internal/submodule-checkout.js';
import { deriveGitlinkContext } from '../../../../../src/application/primitives/internal/submodule-context.js';
import { commonGitDir } from '../../../../../src/application/primitives/path-layout.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { embedRepository, withSubmodule, workPath } from '../submodule-fixtures.js';

const SUB = 'sub' as FilePath;
const OWN_WORK_TREE = '../../../sub';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    return (err as { data: unknown }).data;
  }
  return undefined;
};

const moduleDirOf = (ctx: Context): string => `${ctx.layout.gitDir}/modules/sub`;

/** A context of the module repository that has read nothing yet. */
const freshChild = (ctx: Context): Context => deriveGitlinkContext(ctx, moduleDirOf(ctx), SUB);

const NO_WAIT = '[core]\n\tconfigLockTimeout = 0\n';

const superConfigured = (ctx: Context, config: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);

const holdModuleLock = (ctx: Context): Promise<void> =>
  ctx.fs.writeUtf8(`${moduleDirOf(ctx)}/config.lock`, '');

const childConfigured = async (ctx: Context, config: string): Promise<Context> => {
  await ctx.fs.writeUtf8(`${moduleDirOf(ctx)}/config`, config);
  return freshChild(ctx);
};

/** The work tree spelled with `/`, which every host reads and the config needs no escape for. */
const childRecording = async (ctx: Context, workTree: string): Promise<Context> =>
  childConfigured(ctx, `[core]\n\tworktree = ${workTree.replaceAll('\\', '/')}\n`);

/** A `.git` file is read by the rules of a POSIX path, which know no drive. */
const WINDOWS = process.platform === 'win32';

const configOf = (ctx: Context): Promise<string> => ctx.fs.readUtf8(`${moduleDirOf(ctx)}/config`);

const writeDotGit = async (ctx: Context, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(workPath(ctx, 'sub/.git'), content);
};

/** A node superproject beside an empty `outside` directory, neither inside the other. */
const nodeSuperproject = async (): Promise<{
  readonly ctx: Context;
  readonly root: string;
  readonly outside: string;
}> => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-submodule-checkout-')));
  tempRoots.push(root);
  const workDir = path.posix.join(root, 'super');
  const outside = path.posix.join(root, 'outside');
  await mkdir(workDir);
  await mkdir(outside);
  const ctx = createNodeContext({ workDir });
  await init(ctx);
  return { ctx, root, outside };
};

const nodeChildRecording = async (ctx: Context, workTree: string): Promise<Context> => {
  await init(freshChild(ctx));
  return childRecording(ctx, workTree);
};

/** A repository lying outside the superproject, the submodule's `.git` naming it. */
const nodeRepositoryOutside = async (): Promise<{
  readonly ctx: Context;
  readonly gitDir: string;
}> => {
  const { ctx, outside } = await nodeSuperproject();
  await init(createNodeContext({ workDir: outside }));
  const gitDir = `${outside}/.git`;
  await mkdir(workPath(ctx, 'sub'));
  await writeFile(workPath(ctx, 'sub/.git'), `gitdir: ${gitDir}\n`);
  return { ctx, gitDir };
};

describe('checkedOutRepository', () => {
  describe('Given a .git file that is missing', () => {
    describe('When the checkout is read', () => {
      it('Then there is none', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rm(workPath(ctx, 'sub/.git'));
        const sut = checkedOutRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe.each([
    { label: 'a CR', end: '\r' },
    { label: 'a LF', end: '\n' },
    { label: 'a CRLF', end: '\r\n' },
  ])('Given a .git file that ends in $label', ({ end }) => {
    describe('When the checkout is read', () => {
      it('Then the repository it names without that end is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await writeDotGit(ctx, `gitdir: ../.git/modules/sub${end}`);
        const sut = checkedOutRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result?.layout.gitDir).toBe(moduleDirOf(ctx));
      });
    });
  });

  describe('Given a .git file that holds a LF inside its path', () => {
    describe('When the checkout is read', () => {
      it('Then the path is read with the LF in it', async () => {
        // Arrange
        const { ctx } = await withSubmodule('sub', 'a\nb');
        const sut = checkedOutRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result?.layout.gitDir).toBe(`${ctx.layout.gitDir}/modules/a\nb`);
      });
    });
  });

  describe('Given a .git file that leads nowhere', () => {
    describe('When the checkout is read', () => {
      it('Then it refuses as a gitfile that points to no valid repository', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await writeDotGit(ctx, 'gitdir: ../.git/modules/nowhere\n');
        const sut = checkedOutRepository;

        // Act
        const result = await refusalOf(() => sut(ctx, SUB));

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe('Given a .git file that is not a pointer', () => {
    describe('When the checkout is read', () => {
      it('Then it refuses as a repository git cannot read', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await writeDotGit(ctx, 'garbage\n');
        const sut = checkedOutRepository;

        // Act
        const result = await refusalOf(() => sut(ctx, SUB));

        // Assert
        expect(result).toEqual({ code: 'NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe('Given a .git file that is an empty directory instead', () => {
    describe('When the checkout is read', () => {
      it('Then there is none', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rm(workPath(ctx, 'sub/.git'));
        await ctx.fs.mkdir(workPath(ctx, 'sub/.git'));
        const sut = checkedOutRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a .git file that is a repository directory instead', () => {
    describe('When the checkout is read', () => {
      it('Then that repository is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embedRepository(ctx, 'sub', moduleDirOf(ctx));
        const sut = checkedOutRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result?.layout.gitDir).toBe(workPath(ctx, 'sub/.git'));
      });
    });
  });

  describe.skipIf(WINDOWS)(
    'Given a .git file that leads outside the superproject, on a node context',
    () => {
      describe('When the checkout is read', () => {
        it('Then that repository is reached and written', async () => {
          // Arrange
          const { ctx, gitDir } = await nodeRepositoryOutside();
          const sut = checkedOutRepository;

          // Act
          const result = await sut(ctx, SUB);
          await result?.fs.writeUtf8(`${result.layout.gitDir}/written`, 'w\n');

          // Assert
          expect(result?.layout.gitDir).toBe(gitDir);
          expect(await readFile(`${gitDir}/written`, 'utf8')).toBe('w\n');
        });
      });
    },
  );

  describe('Given a .git file that leads outside the superproject, on a memory context', () => {
    describe('When the checkout is read', () => {
      it('Then it refuses as a gitfile that points to no valid repository', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await writeDotGit(ctx, 'gitdir: /elsewhere/.git\n');
        const sut = checkedOutRepository;

        // Act
        const result = await refusalOf(() => sut(ctx, SUB));

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe.skipIf(WINDOWS)(
    'Given a repository that records a work tree outside the superproject',
    () => {
      describe('When the checkout is read and the context writes there', () => {
        it('Then the write is refused', async () => {
          // Arrange
          const { ctx, outside } = await nodeSuperproject();
          await nodeChildRecording(ctx, outside);
          await mkdir(workPath(ctx, 'sub'));
          await writeFile(workPath(ctx, 'sub/.git'), 'gitdir: ../.git/modules/sub\n');
          const sut = checkedOutRepository;

          // Act
          const child = await sut(ctx, SUB);
          const result = await refusalOf(async () => child?.fs.writeUtf8(`${outside}/w`, 'w\n'));

          // Assert
          expect(result).toEqual({ code: 'PERMISSION_DENIED', path: `${outside}/w` });
        });
      });
    },
  );
});

describe('recordWorkTree', () => {
  describe('Given a repository that records no work tree', () => {
    describe('When the work tree is recorded', () => {
      it('Then the config file is left byte for byte', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childConfigured(ctx, '[core]\n  bare=false\n');
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe('[core]\n  bare=false\n');
      });
    });
  });

  describe('Given a locked config that records no work tree', () => {
    describe('When the work tree is recorded', () => {
      it('Then it returns and the config file is left byte for byte', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await superConfigured(ctx, NO_WAIT);
        const child = await childConfigured(ctx, `[core]\n  bare=false\n${NO_WAIT}`);
        await holdModuleLock(ctx);
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe(`[core]\n  bare=false\n${NO_WAIT}`);
      });
    });
  });

  describe('Given a repository that records the path of the submodule', () => {
    describe('When the work tree is recorded', () => {
      it('Then the line is rewritten all the same', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childConfigured(ctx, `[core]\n  worktree=${OWN_WORK_TREE}\n`);
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe(`[core]\n\tworktree = ${OWN_WORK_TREE}\n`);
      });
    });
  });

  describe('Given a locked config that records the path of the submodule', () => {
    describe('When the work tree is recorded', () => {
      it('Then it refuses the locked config', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await superConfigured(ctx, NO_WAIT);
        const child = await childConfigured(
          ctx,
          `[core]\n\tworktree = ${OWN_WORK_TREE}\n\tconfigLockTimeout = 0\n`,
        );
        await holdModuleLock(ctx);
        const sut = recordWorkTree;

        // Act
        const result = await refusalOf(() => sut(child, ctx));

        // Assert
        expect(result).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${moduleDirOf(ctx)}/config.lock`,
        });
      });
    });
  });

  describe('Given a repository that records another work tree', () => {
    describe('When the work tree is recorded', () => {
      it('Then the path of the submodule replaces it, relative to the repository', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childRecording(ctx, '../../../elsewhere');
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe(`[core]\n\tworktree = ${OWN_WORK_TREE}\n`);
      });
    });
  });
});

describe('recordWorkTree under the settings of the superproject', () => {
  const BAD_TIMEOUT = '[core]\n\tconfigLockTimeout = abc\n';
  const RECORDED = `[core]\n\tworktree = ${OWN_WORK_TREE}\n`;

  describe('Given a bad lock timeout in the module alone', () => {
    describe('When the work tree is recorded', () => {
      it('Then the config is written', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childConfigured(ctx, `${RECORDED}${BAD_TIMEOUT}`);
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe(`${RECORDED}${BAD_TIMEOUT}`);
      });
    });
  });

  describe('Given a bad lock timeout in the superproject', () => {
    describe('When the work tree is recorded', () => {
      it('Then it refuses the value and leaves the config', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await superConfigured(ctx, BAD_TIMEOUT);
        const child = await childConfigured(ctx, `[core]\n  worktree=${OWN_WORK_TREE}\n`);
        const sut = recordWorkTree;

        // Act
        const result = await refusalOf(() => sut(child, ctx));

        // Assert
        expect(result).toMatchObject({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'core.configlocktimeout',
          value: 'abc',
        });
        expect(await configOf(ctx)).toBe(`[core]\n  worktree=${OWN_WORK_TREE}\n`);
      });
    });
  });
});

describe('recordWorkTree over symbolic links', () => {
  describe.skipIf(WINDOWS)('Given a directory above the repository that is a link', () => {
    describe('When the work tree is recorded', () => {
      it('Then the path between the real directories is written', async () => {
        // Arrange
        const { ctx, outside } = await nodeSuperproject();
        await init(freshChild(ctx));
        await mkdir(workPath(ctx, 'sub'));
        await rename(`${ctx.layout.gitDir}/modules`, `${outside}/modules`);
        await symlink(`${outside}/modules`, `${ctx.layout.gitDir}/modules`);
        const child = await childRecording(ctx, '../../../elsewhere');
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe('[core]\n\tworktree = ../../../super/sub\n');
      });
    });
  });

  describe.skipIf(WINDOWS)('Given a superproject opened through a link', () => {
    describe('When the work tree is recorded', () => {
      it('Then the path between the real directories is written', async () => {
        // Arrange
        const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-submodule-link-')));
        tempRoots.push(root);
        await mkdir(`${root}/deep/super/sub`, { recursive: true });
        await symlink(`${root}/deep/super`, `${root}/link`);
        const ctx = createNodeContext({ workDir: `${root}/link` });
        await init(ctx);
        const child = await nodeChildRecording(ctx, '../../../elsewhere');
        const sut = recordWorkTree;

        // Act
        await sut(child, ctx);

        // Assert
        expect(await configOf(ctx)).toBe(`[core]\n\tworktree = ${OWN_WORK_TREE}\n`);
      });
    });
  });
});

describe('inRecordedWorkTree', () => {
  describe.each([
    { label: 'no work tree', config: '[core]\n\tbare = false\n' },
    { label: 'the path of the submodule', config: `[core]\n\tworktree = ${OWN_WORK_TREE}\n` },
  ])('Given a repository that records $label', ({ config }) => {
    describe('When the recorded work tree is entered', () => {
      it('Then the context is the one given', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childConfigured(ctx, config);
        const sut = inRecordedWorkTree;

        // Act
        const result = await sut(child);

        // Assert
        expect(result).toBe(child);
      });
    });
  });

  describe.each([
    { label: 'by a relative path', recorded: () => '../../../other' },
    { label: 'by an absolute path', recorded: (ctx: Context) => workPath(ctx, 'other') },
    { label: 'through a symbolic link', recorded: () => '../../../link' },
  ])('Given a repository that records another directory $label', ({ recorded }) => {
    describe('When the recorded work tree is entered', () => {
      it('Then the work directory and the cwd are that directory', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.mkdir(workPath(ctx, 'other'));
        await ctx.fs.symlink('other', workPath(ctx, 'link'));
        const child = await childRecording(ctx, recorded(ctx));
        const sut = inRecordedWorkTree;

        // Act
        const result = await sut(child);

        // Assert
        expect(result.layout.workDir).toBe(workPath(ctx, 'other'));
        expect(result.cwd).toBe(workPath(ctx, 'other'));
        expect(result.layout.gitDir).toBe(child.layout.gitDir);
      });
    });
  });

  describe('Given a repository that records another directory and a host that scopes file systems', () => {
    describe('When the recorded work tree is entered', () => {
      it('Then the file system reaches the repository and that directory only', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.mkdir(workPath(ctx, 'other'));
        const asked: unknown[] = [];
        const scoping: Context = {
          ...(await childRecording(ctx, '../../../other')),
          worktreeFs: (paths) => {
            asked.push(paths);
            return ctx.fs;
          },
        };
        const sut = inRecordedWorkTree;

        // Act
        await sut(scoping);

        // Assert
        expect(asked).toEqual([
          [scoping.layout.gitDir, commonGitDir(scoping), workPath(ctx, 'other')],
        ]);
      });
    });
  });

  describe.skipIf(WINDOWS)(
    'Given a repository outside that records a directory outside, on a node context',
    () => {
      describe('When the recorded work tree is entered', () => {
        it('Then both are reached and written', async () => {
          // Arrange
          const { ctx, gitDir } = await nodeRepositoryOutside();
          const elsewhere = `${path.posix.dirname(path.posix.dirname(gitDir))}/elsewhere`;
          await mkdir(elsewhere);
          await writeFile(`${gitDir}/config`, `[core]\n\tworktree = ${elsewhere}\n`);
          const reached = await checkedOutRepository(ctx, SUB);
          const sut = inRecordedWorkTree;

          // Act
          const result = await sut(reached as Context);
          await result.fs.writeUtf8(`${elsewhere}/w`, 'w\n');
          await result.fs.writeUtf8(`${gitDir}/g`, 'g\n');

          // Assert
          expect(await readFile(`${elsewhere}/w`, 'utf8')).toBe('w\n');
          expect(await readFile(`${gitDir}/g`, 'utf8')).toBe('g\n');
        });
      });
    },
  );

  describe('Given a repository that records a directory outside, on a node context', () => {
    describe('When the context writes beside the superproject and that directory', () => {
      it('Then the write is refused', async () => {
        // Arrange
        const { ctx, root, outside } = await nodeSuperproject();
        const child = await nodeChildRecording(ctx, outside);
        const sut = inRecordedWorkTree;

        // Act
        const entered = await sut(child);
        const result = await refusalOf(() => entered.fs.writeUtf8(`${root}/beside`, 'w\n'));

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: `${root}/beside` });
      });
    });
  });

  describe('Given a repository that records a directory outside, on a memory context', () => {
    describe('When the recorded work tree is entered', () => {
      it('Then it is refused by the file system', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childRecording(ctx, '/elsewhere');
        const sut = inRecordedWorkTree;

        // Act
        const result = await refusalOf(() => sut(child));

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: '/elsewhere' });
      });
    });
  });

  describe.each([
    {
      label: 'a missing directory',
      recorded: '../../../nowhere',
      code: 'FILE_NOT_FOUND',
      at: 'nowhere',
    },
    {
      label: 'a path under a missing directory',
      recorded: '../../../nowhere/deeper',
      code: 'FILE_NOT_FOUND',
      at: 'nowhere',
    },
    { label: 'a file', recorded: '../../../k', code: 'NOT_A_DIRECTORY', at: 'k' },
    {
      label: 'a path under a file',
      recorded: '../../../k/deeper',
      code: 'NOT_A_DIRECTORY',
      at: 'k/deeper',
    },
  ])('Given a repository that records $label', ({ recorded, code, at }) => {
    describe('When the recorded work tree is entered', () => {
      it(`Then it refuses with ${code} naming where it stopped`, async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childRecording(ctx, recorded);
        const sut = inRecordedWorkTree;

        // Act
        const result = await refusalOf(() => sut(child));

        // Assert
        expect(result).toEqual({ code, path: workPath(ctx, at) });
      });
    });
  });

  describe('Given a repository that records an empty work tree', () => {
    describe('When the recorded work tree is entered', () => {
      it('Then it refuses with FILE_NOT_FOUND naming the empty path', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childRecording(ctx, '');
        const sut = inRecordedWorkTree;

        // Act
        const result = await refusalOf(() => sut(child));

        // Assert
        expect(result).toEqual({ code: 'FILE_NOT_FOUND', path: '' });
      });
    });
  });

  describe('Given a repository whose work tree key has no value', () => {
    describe('When the recorded work tree is entered', () => {
      it('Then it refuses with CONFIG_MISSING_VALUE naming the key and its line', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = await childConfigured(ctx, '[core]\n\tworktree\n');
        const sut = inRecordedWorkTree;

        // Act
        const result = await refusalOf(() => sut(child));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'core.worktree',
          source: `${moduleDirOf(ctx)}/config`,
          line: 2,
        });
      });
    });
  });
});

describe('inRecordedWorkTree under Windows path syntax', () => {
  describe.each([
    { recorded: 'C:/other', named: 'C:/other' },
    { recorded: '../../../other', named: '/repo/other' },
  ])('Given a repository that records $recorded', ({ recorded, named }) => {
    describe('When the recorded work tree is entered', () => {
      it('Then a drive makes the path absolute', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const child = { ...(await childRecording(ctx, recorded)), windowsPathSyntax: true };
        const sut = inRecordedWorkTree;

        // Act
        const result = await refusalOf(() => sut(child));

        // Assert
        expect(result).toEqual({ code: 'FILE_NOT_FOUND', path: named });
      });
    });
  });
});
