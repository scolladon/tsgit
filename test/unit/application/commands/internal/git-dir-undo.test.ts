import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { bootstrapRepository } from '../../../../../src/application/commands/internal/bootstrap.js';
import {
  gitDirUndo,
  holdGitDir,
} from '../../../../../src/application/commands/internal/git-dir-undo.js';
import type { RefName } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

const namesIn = async (ctx: Context): Promise<ReadonlyArray<string> | undefined> => {
  if (!(await ctx.fs.exists(ctx.layout.gitDir))) return undefined;
  return (await ctx.fs.readdir(ctx.layout.gitDir)).map(({ name }) => name);
};

const buildRepository = async (ctx: Context): Promise<void> => {
  await bootstrapRepository(ctx, { initialBranch: 'main', bare: false });
};

describe('gitDirUndo', () => {
  describe('Given no git directory', () => {
    describe('When what was made there is undone', () => {
      it('Then the directory goes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await namesIn(ctx)).toBeUndefined();
      });
    });
  });

  describe('Given an empty git directory', () => {
    describe('When what was made there is undone', () => {
      it('Then it is empty again', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(ctx.layout.gitDir);
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await namesIn(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a git directory that holds something', () => {
    describe('When what was made there is undone', () => {
      it('Then all of it stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/b/HEAD`, 'own\n');
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/b/HEAD`)).toBe('own\n');
      });
    });
  });

  describe('Given a file where the git directory goes', () => {
    describe('When it is undone', () => {
      it('Then the file stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(ctx.layout.gitDir, 'own\n');
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await undo();

        // Assert
        expect(await ctx.fs.readUtf8(ctx.layout.gitDir)).toBe('own\n');
      });
    });
  });
});

describe('holdGitDir', () => {
  const BRANCH = 'trunk' as RefName;
  const at = (gitDir: string, workDir?: string): Context => {
    const ctx = createMemoryContext();
    return { ...ctx, layout: { ...ctx.layout, gitDir, workDir } } as Context;
  };

  describe('Given a git directory it can take', () => {
    describe('When it is held', () => {
      it('Then it holds a HEAD on the branch and nothing else', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = holdGitDir;

        // Act
        await sut(ctx, BRANCH);

        // Assert
        expect(await namesIn(ctx)).toEqual(['HEAD']);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe('ref: refs/heads/trunk\n');
      });
    });
  });

  describe('Given a work tree that is missing, and the directories above it', () => {
    describe('When what was made there is undone', () => {
      it('Then the work tree goes and the directories above it stay', async () => {
        // Arrange
        const ctx = at('/repo/x/y/.git', '/repo/x/y');
        const sut = holdGitDir;

        // Act
        const undo = await sut(ctx, BRANCH);
        await undo();

        // Assert
        expect(await ctx.fs.exists('/repo/x/y')).toBe(false);
        expect(await ctx.fs.exists('/repo/x')).toBe(true);
      });
    });
  });

  describe('Given a work tree that is missing, and a file put there later', () => {
    describe('When what was made there is undone', () => {
      it('Then the file stays', async () => {
        // Arrange
        const ctx = at('/repo/y/.git', '/repo/y');
        const sut = holdGitDir;

        // Act
        const undo = await sut(ctx, BRANCH);
        await ctx.fs.writeUtf8('/repo/y/own', 'own\n');
        await undo();

        // Assert
        expect(await ctx.fs.readUtf8('/repo/y/own')).toBe('own\n');
        expect(await ctx.fs.exists('/repo/y/.git')).toBe(false);
      });
    });
  });

  describe('Given an empty work tree', () => {
    describe('When what was made there is undone', () => {
      it('Then the work tree stays, empty', async () => {
        // Arrange
        const ctx = at('/repo/y/.git', '/repo/y');
        await ctx.fs.mkdir('/repo/y');
        const sut = holdGitDir;

        // Act
        const undo = await sut(ctx, BRANCH);
        await undo();

        // Assert
        expect(await ctx.fs.readdir('/repo/y')).toEqual([]);
      });
    });
  });

  describe('Given a git directory without a work tree', () => {
    describe('When what was made there is undone', () => {
      it('Then the directory goes', async () => {
        // Arrange
        const ctx = at('/repo/bare');
        const sut = holdGitDir;

        // Act
        const undo = await sut(ctx, BRANCH);
        await undo();

        // Assert
        expect(await namesIn(ctx)).toBeUndefined();
      });
    });
  });

  describe('Given a git directory that is a link to an empty one', () => {
    describe('When what was made there is undone', () => {
      it('Then the link stays and leads to an empty directory', async () => {
        // Arrange
        const ctx = at('/repo/link');
        await ctx.fs.mkdir('/repo/real');
        await ctx.fs.symlink('real', '/repo/link');
        const sut = holdGitDir;

        // Act
        const undo = await sut(ctx, BRANCH);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await ctx.fs.readlink('/repo/link')).toBe('real');
        expect(await ctx.fs.readdir('/repo/real')).toEqual([]);
      });
    });
  });
});
