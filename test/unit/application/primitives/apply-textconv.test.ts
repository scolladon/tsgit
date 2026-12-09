import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { applyTextconv } from '../../../../src/application/primitives/apply-textconv.js';
import { getSpawnCwd } from '../../../../src/application/primitives/path-layout.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { CommandRequest, CommandRunner } from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';

const utf8 = new TextEncoder();

const stagedInputs = async (ctx: Context): Promise<ReadonlyArray<string>> => {
  if (!(await ctx.fs.exists(ctx.layout.gitDir))) return [];
  return (await ctx.fs.readdir(ctx.layout.gitDir))
    .map((entry) => entry.name)
    .filter((name) => name.startsWith('git-blob-'));
};

/** The one argument of the driver: the last word of the `sh -c` invocation. */
const argumentOf = (req: CommandRequest): string => req.args?.at(-1) ?? '';

describe('applyTextconv', () => {
  describe('Given a command and content bytes', () => {
    describe('When applyTextconv is called', () => {
      it('Then it runs the command through sh -c with the staged file as its one argument and returns stdout', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let captured: CommandRequest | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            captured = req;
            return { exitCode: 0, stdout: utf8.encode('HELLO WORLD\n') };
          },
        };

        // Act
        const result = await applyTextconv(
          ctx,
          runner,
          'tr a-z A-Z',
          utf8.encode('hello world\n'),
          'f.txt',
        );

        // Assert
        expect(result).toEqual(utf8.encode('HELLO WORLD\n'));
        expect(captured?.command).toBe('sh');
        expect(captured?.args).toEqual([
          '-c',
          'tr a-z A-Z "$@"',
          'tr a-z A-Z',
          expect.stringMatching(/\/git-blob-[A-Za-z0-9]{6}\/f\.txt$/),
        ]);
      });
    });
  });

  describe('Given a command free of shell metacharacters', () => {
    describe.each([
      'cat',
      '/usr/bin/cat',
      './convert.sh',
      'do-convert_v2.py',
      'a]b',
      'a{b}',
      'a!b^c@d+e,f:g',
    ])('When applyTextconv runs %s', (command) => {
      it('Then it execs the program directly with the staged file as its only argument', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let captured: CommandRequest | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            captured = req;
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctx, runner, command, utf8.encode('x\n'), 'f.txt');

        // Assert
        expect(captured?.command).toBe(command);
        expect(captured?.args).toEqual([
          expect.stringMatching(/\/git-blob-[A-Za-z0-9]{6}\/f\.txt$/),
        ]);
      });
    });
  });

  describe('Given a command holding a shell metacharacter or whitespace', () => {
    describe.each([...'|&;<>()$`\\"\' \t\n*?[#~=%'])('When the character is %j', (character) => {
      it('Then it runs through sh -c with the staged file as the shell argument', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const command = `tool${character}x`;
        let captured: CommandRequest | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            captured = req;
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctx, runner, command, utf8.encode('x\n'), 'f.txt');

        // Assert
        expect(captured?.command).toBe('sh');
        expect(captured?.args).toEqual([
          '-c',
          `${command} "$@"`,
          command,
          expect.stringMatching(/\/git-blob-[A-Za-z0-9]{6}\/f\.txt$/),
        ]);
      });
    });
  });

  describe('Given a gitDir holding a space', () => {
    describe('When applyTextconv is called', () => {
      it('Then the staged path reaches the driver as one argument', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const spaced = { ...ctx, layout: { ...ctx.layout, gitDir: '/repo/a b/.git' } };
        let captured: CommandRequest | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            captured = req;
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(spaced, runner, 'cat', utf8.encode('x\n'), 'f.txt');

        // Assert
        expect(captured?.args?.length).toBe(1);
        expect(argumentOf(captured as CommandRequest)).toMatch(
          /^\/repo\/a b\/\.git\/git-blob-[A-Za-z0-9]{6}\/f\.txt$/,
        );
      });
    });
  });

  describe('Given a nested blob path', () => {
    describe('When the driver reads its argument', () => {
      it('Then the file holds the content and is named after the basename alone', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let seen: { path: string; bytes: Uint8Array } | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            const path = argumentOf(req);
            seen = { path, bytes: await ctx.fs.read(path) };
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctx, runner, 'cat', utf8.encode('payload\n'), 'd/e/f.txt');

        // Assert
        expect(seen?.bytes).toEqual(utf8.encode('payload\n'));
        expect(seen?.path.endsWith('/f.txt')).toBe(true);
        expect(seen?.path.endsWith('/e/f.txt')).toBe(false);
      });
    });
  });

  describe('Given a command runner that returns undefined stdout', () => {
    describe('When applyTextconv is called', () => {
      it('Then it returns an empty Uint8Array (defensive fallback)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner: CommandRunner = { run: async () => ({ exitCode: 0 }) };

        // Act
        const result = await applyTextconv(ctx, runner, 'cat', utf8.encode('some\n'), 'f');

        // Assert
        expect(result).toEqual(new Uint8Array(0));
      });
    });
  });

  describe('Given a textconv driver that exits non-zero', () => {
    describe('When applyTextconv is called', () => {
      it('Then it throws TEXTCONV_FAILED with the command and exit code and removes the staging directory', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 1, stdout: utf8.encode('partial\n') }),
        };

        // Act
        let caught: unknown;
        try {
          await applyTextconv(ctx, runner, 'false', utf8.encode('x\n'), 'f');
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'TEXTCONV_FAILED',
          command: 'false',
          exitCode: 1,
        });
        expect(await stagedInputs(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a runner that rejects', () => {
    describe('When applyTextconv is called', () => {
      it('Then the rejection propagates and the staging directory is removed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const failure = new Error('spawn exploded');
        const runner: CommandRunner = {
          run: async () => {
            throw failure;
          },
        };

        // Act
        const caught = await applyTextconv(ctx, runner, 'cat', utf8.encode('x\n'), 'f').catch(
          (error: unknown) => error,
        );

        // Assert
        expect(caught).toBe(failure);
        expect(await stagedInputs(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a runner that rejects and a staging file that cannot be removed', () => {
    describe('When applyTextconv is called', () => {
      it('Then the runner failure is the one reported, the removal failure its cause', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const removal = new Error('rm denied');
        const broken = { ...ctx, fs: { ...ctx.fs, rm: async () => Promise.reject(removal) } };
        const failure = new Error('spawn exploded');
        const runner: CommandRunner = {
          run: async () => {
            throw failure;
          },
        };

        // Act
        const caught = await applyTextconv(broken, runner, 'cat', utf8.encode('x\n'), 'f').catch(
          (error: unknown) => error,
        );

        // Assert
        expect(caught).toBe(failure);
        expect((caught as Error).cause).toBe(removal);
      });
    });
  });

  describe('Given a driver that succeeds and a staging file that cannot be removed', () => {
    describe('When applyTextconv is called', () => {
      it('Then the converted bytes are returned, as git only warns about the leftover', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const broken = {
          ...ctx,
          fs: { ...ctx.fs, rm: async () => Promise.reject(new Error('rm denied')) },
        };
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: utf8.encode('OUT\n') }),
        };

        // Act
        const result = await applyTextconv(broken, runner, 'cat', utf8.encode('x\n'), 'f');

        // Assert
        expect(result).toEqual(utf8.encode('OUT\n'));
      });
    });
  });

  describe('Given a driver that removes its own input', () => {
    describe('When applyTextconv is called', () => {
      it('Then the missing file is no failure and the directory is still removed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner: CommandRunner = {
          run: async (req) => {
            await ctx.fs.rm(argumentOf(req));
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctx, runner, 'mv', utf8.encode('x\n'), 'f');

        // Assert
        expect(await stagedInputs(ctx)).toEqual([]);
      });
    });
  });

  describe('Given an empty textconv command', () => {
    describe('When applyTextconv is called', () => {
      it('Then it throws TEXTCONV_FAILED without an exit code and never runs or stages anything', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let runnerCalled = false;
        const runner: CommandRunner = {
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0 };
          },
        };

        // Act
        let caught: unknown;
        try {
          await applyTextconv(ctx, runner, '', utf8.encode('x\n'), 'f');
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'TEXTCONV_FAILED', command: '' });
        expect(runnerCalled).toBe(false);
        expect(await stagedInputs(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a successful run', () => {
    describe('When applyTextconv finishes', () => {
      it('Then no staging directory is left behind', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: utf8.encode('OUT\n') }),
        };

        // Act
        await applyTextconv(ctx, runner, 'cmd', utf8.encode('test\n'), 'f');

        // Assert
        expect(await stagedInputs(ctx)).toEqual([]);
      });
    });
  });

  describe('Given two overlapping invocations over the same path', () => {
    describe('When the first finishes while the second still runs', () => {
      it('Then each stages its own file and both succeed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let releaseSecond: () => void = () => undefined;
        const secondGate = new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
        const staged: string[] = [];
        const runner: CommandRunner = {
          run: async (req) => {
            const path = argumentOf(req);
            staged.push(path);
            if (staged.length === 2) await secondGate;
            return { exitCode: 0, stdout: await ctx.fs.read(path) };
          },
        };
        const first = applyTextconv(ctx, runner, 'cat', utf8.encode('one\n'), 'f.txt');
        const second = applyTextconv(ctx, runner, 'cat', utf8.encode('two\n'), 'f.txt');

        // Act
        const firstResult = await first;
        releaseSecond();
        const secondResult = await second;

        // Assert
        expect(firstResult).toEqual(utf8.encode('one\n'));
        expect(secondResult).toEqual(utf8.encode('two\n'));
        expect(staged[0]).not.toBe(staged[1]);
      });
    });
  });

  describe('Given ctx.signal is set', () => {
    describe('When applyTextconv is called', () => {
      it('Then it threads signal to the runner request', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const controller = new AbortController();
        const ctxWithSignal = { ...ctx, signal: controller.signal };
        let capturedSignal: AbortSignal | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            capturedSignal = req.signal;
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctxWithSignal, runner, 'cmd', utf8.encode('d\n'), 'f');

        // Assert
        expect(capturedSignal).toBe(controller.signal);
      });
    });
  });

  describe('Given a context with no abort signal', () => {
    describe('When applyTextconv is called', () => {
      it('Then the signal key is absent from the runner request (not just undefined)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let capturedReq: CommandRequest | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            capturedReq = req;
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctx, runner, 'cmd', utf8.encode('d\n'), 'f');

        // Assert
        expect(Object.hasOwn(capturedReq ?? {}, 'signal')).toBe(false);
      });
    });
  });

  describe('Given a context with a gitDir layout', () => {
    describe('When applyTextconv is called', () => {
      it('Then env.GIT_DIR is set to ctx.layout.gitDir and the driver runs in the spawn cwd', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let capturedReq: CommandRequest | undefined;
        const runner: CommandRunner = {
          run: async (req) => {
            capturedReq = req;
            return { exitCode: 0 };
          },
        };

        // Act
        await applyTextconv(ctx, runner, 'cmd', utf8.encode('d\n'), 'f');

        // Assert
        expect(capturedReq?.env.GIT_DIR).toBe(ctx.layout.gitDir);
        expect(capturedReq?.cwd).toBe(getSpawnCwd(ctx.layout));
      });
    });
  });
});
