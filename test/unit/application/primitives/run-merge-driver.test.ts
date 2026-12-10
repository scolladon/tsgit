import { describe, expect, it, vi } from 'vitest';

import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryCommandRunner } from '../../../../src/adapters/memory/memory-command-runner.js';
import { runMergeDriver } from '../../../../src/application/primitives/run-merge-driver.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { FilePath } from '../../../../src/domain/objects/object-id.js';
import type { CommandRequest } from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

const baseInput = {
  command: '%O %A %B',
  base: enc('BASE'),
  ours: enc('OURS'),
  theirs: enc('THEIRS'),
  path: 'f.txt' as FilePath,
  markerSize: 7,
  labels: { ours: 'HEAD', theirs: 'feature', base: 'main' },
};

/** The three `%O %A %B` words of a request made with the default `%O %A %B` command. */
const namesOf = (req: CommandRequest): string[] => req.command.split(' ').slice(0, 3);

/** Driver that copies the `%O` file onto the `%A` output and exits 0. */
const copyBaseToOutput =
  (ctx: Context) =>
  async (req: CommandRequest): Promise<number> => {
    const [o, a] = req.command.split(' ');
    await ctx.fs.write(`${req.cwd}/${a}`, await ctx.fs.read(`${req.cwd}/${o}`));
    return 0;
  };

/** Makes the first removal fail with `failure`; later ones go through. */
const failFirstRemoval = (ctx: Context, failure: Error): void => {
  const removed = ctx.fs.rm.bind(ctx.fs);
  let first = true;
  vi.spyOn(ctx.fs, 'rm').mockImplementation(async (path) => {
    if (!first) return removed(path);
    first = false;
    throw failure;
  });
};

const leftAtTop = async (ctx: Context): Promise<string[]> =>
  (await ctx.fs.readdir(`${ctx.layout.workDir}`))
    .map((entry) => entry.name)
    .filter((name) => name.startsWith('.merge_file_'));

describe('runMergeDriver', () => {
  describe('Given a driver that exits 0', () => {
    describe('When run', () => {
      it('Then the merge is clean with the output-file bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(copyBaseToOutput(ctx));

        // Act
        const result = await runMergeDriver(ctx, runner, baseInput);

        // Assert
        expect(result.status).toBe('clean');
        expect(result.status === 'clean' && dec(result.bytes)).toBe('BASE');
      });
    });
  });

  describe('Given a command using the marker-size and label placeholders', () => {
    describe('When run', () => {
      it('Then %L %S %X %Y are substituted from markerSize and labels', async () => {
        // Arrange
        const ctx = createMemoryContext();
        let captured = '';
        const runner = new MemoryCommandRunner(async (req) => {
          captured = req.command;
          const a = req.command.split(' ')[0] as string;
          await ctx.fs.write(`${req.cwd}/${a}`, enc('x'));
          return 0;
        });

        // Act
        await runMergeDriver(ctx, runner, {
          ...baseInput,
          command: '%A | %L | %S | %X | %Y',
          markerSize: 15,
          labels: { ours: 'HEAD', theirs: '2c77705 (s)', base: 'parent of 2c77705 (s)' },
        });

        // Assert
        expect(captured.endsWith(" | 15 | 'parent of 2c77705 (s)' | 'HEAD' | '2c77705 (s)'")).toBe(
          true,
        );
      });
    });
  });

  describe('Given a driver that exits non-zero', () => {
    describe('When run', () => {
      it('Then the merge is a content conflict carrying the output bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(async (req) => {
          const a = req.command.split(' ')[1] as string;
          await ctx.fs.write(`${req.cwd}/${a}`, enc('<<< markers'));
          return 1;
        });

        // Act
        const result = await runMergeDriver(ctx, runner, baseInput);

        // Assert
        expect(result.status).toBe('conflict');
        expect(result.status === 'conflict' && result.conflictType).toBe('content');
        expect(result.status === 'conflict' && dec(result.markedBytes)).toBe('<<< markers');
      });
    });
  });

  describe('Given an add/add merge (no base)', () => {
    describe('When run', () => {
      it('Then the `%O` file is written empty', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(copyBaseToOutput(ctx));

        // Act
        const result = await runMergeDriver(ctx, runner, { ...baseInput, base: undefined });

        // Assert — the copied `%O` content is empty
        expect(result.status === 'clean' && dec(result.bytes)).toBe('');
      });
    });
  });

  describe('Given a completed driver run', () => {
    describe('When it finishes', () => {
      it('Then no temp file is left at the work-tree top', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(copyBaseToOutput(ctx));

        // Act
        await runMergeDriver(ctx, runner, baseInput);

        // Assert
        for (const name of namesOf(runner.calls[0] as CommandRequest)) {
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/${name}`)).toBe(false);
        }
      });
    });
  });

  describe('Given a driver that fails', () => {
    describe('When it throws', () => {
      it('Then the failure propagates and no temp file is left', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(async () => {
          throw new Error('driver crashed');
        });

        // Act
        const attempt = runMergeDriver(ctx, runner, baseInput);

        // Assert
        await expect(attempt).rejects.toThrow('driver crashed');
        for (const name of namesOf(runner.calls[0] as CommandRequest)) {
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/${name}`)).toBe(false);
        }
      });
    });

    describe('When it throws and a temp file cannot be removed', () => {
      it('Then the driver failure propagates carrying the cleanup failure as its cause', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const driverFailure = new Error('driver crashed');
        const cleanupFailure = new TsgitError({ code: 'PERMISSION_DENIED', path: '/stuck' });
        const runner = new MemoryCommandRunner(async () => {
          failFirstRemoval(ctx, cleanupFailure);
          throw driverFailure;
        });

        // Act
        const result = await runMergeDriver(ctx, runner, baseInput).catch(
          (error: unknown) => error,
        );

        // Assert
        expect(result).toBe(driverFailure);
        expect((result as Error).cause).toBe(cleanupFailure);
        expect(await leftAtTop(ctx)).toHaveLength(1);
      });
    });

    describe('When the second temp file cannot be created', () => {
      it('Then that failure propagates, the driver never runs and no temp file is left', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const failure = new TsgitError({ code: 'PERMISSION_DENIED', path: '/denied' });
        const created = ctx.fs.writeExclusive.bind(ctx.fs);
        let writes = 0;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path, data) => {
          writes += 1;
          if (writes === 2) throw failure;
          return created(path, data);
        });
        const runner = new MemoryCommandRunner();

        // Act
        const result = await runMergeDriver(ctx, runner, baseInput).catch(
          (error: unknown) => error,
        );

        // Assert
        expect(result).toBe(failure);
        expect(runner.calls).toEqual([]);
        expect(await leftAtTop(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a driver that succeeds but a temp file cannot be removed', () => {
    describe('When it finishes', () => {
      it('Then the merge proceeds with the driver output as git only warns', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const cleanupFailure = new TsgitError({ code: 'PERMISSION_DENIED', path: '/stuck' });
        const runner = new MemoryCommandRunner(async (req) => {
          failFirstRemoval(ctx, cleanupFailure);
          return copyBaseToOutput(ctx)(req);
        });

        // Act
        const result = await runMergeDriver(ctx, runner, baseInput);

        // Assert
        expect(result).toEqual({ status: 'clean', bytes: enc('BASE') });
        expect(await leftAtTop(ctx)).toHaveLength(1);
      });
    });
  });

  describe('Given a driver that removes its own output file', () => {
    describe('When the merge reads it back', () => {
      it('Then the merge fails as a failed strategy and every temp file is removed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(async (req) => {
          await ctx.fs.rm(`${req.cwd}/${req.command.split(' ')[1]}`);
          return 0;
        });

        // Act
        const attempt = runMergeDriver(ctx, runner, baseInput);

        // Assert
        await expect(attempt).rejects.toMatchObject({
          data: { code: 'MERGE_STRATEGY_FAILED', strategy: 'ort' },
        });
        for (const name of namesOf(runner.calls[0] as CommandRequest)) {
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/${name}`)).toBe(false);
        }
      });
    });
  });

  describe('Given a driver that replaces its output file with a directory', () => {
    describe('When the merge reads it back', () => {
      it('Then the merge fails as a failed strategy carrying the read failure and every temp file is removed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(async (req) => {
          const output = `${req.cwd}/${req.command.split(' ')[1]}`;
          await ctx.fs.rm(output);
          await ctx.fs.mkdir(output);
          return 0;
        });

        // Act
        const attempt = runMergeDriver(ctx, runner, baseInput);

        // Assert
        const failure = await attempt.then(
          () => undefined,
          (error: unknown) => error as { data: unknown; cause: { data: { code: string } } },
        );
        expect(failure?.data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'ort' });
        expect(failure?.cause.data.code).toBe('PERMISSION_DENIED');
        for (const name of namesOf(runner.calls[0] as CommandRequest)) {
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/${name}`)).toBe(false);
        }
      });
    });
  });

  describe('Given the %O %A %B placeholders', () => {
    describe('When the command is substituted', () => {
      it('Then each is a distinct relative .merge_file_ name matching git', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner();

        // Act
        await runMergeDriver(ctx, runner, baseInput);

        // Assert
        const names = namesOf(runner.calls[0] as CommandRequest);
        expect(names).toHaveLength(3);
        for (const name of names) expect(name).toMatch(/^\.merge_file_[A-Za-z0-9]{6}$/);
        expect(new Set(names).size).toBe(3);
      });
    });
  });

  describe('Given a driver running', () => {
    describe('When it inspects the work-tree top', () => {
      it('Then each temp file holds its version there', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const seen: string[] = [];
        const runner = new MemoryCommandRunner(async (req) => {
          for (const name of namesOf(req)) seen.push(dec(await ctx.fs.read(`${req.cwd}/${name}`)));
          return 0;
        });

        // Act
        await runMergeDriver(ctx, runner, baseInput);

        // Assert
        expect(seen).toEqual(['BASE', 'OURS', 'THEIRS']);
      });
    });
  });

  describe('Given a driver that rewrites %A', () => {
    describe('When the merge finishes', () => {
      it('Then the rewritten content is read back from that file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(async (req) => {
          await ctx.fs.write(`${req.cwd}/${req.command.split(' ')[1]}`, enc('REWRITTEN'));
          return 0;
        });

        // Act
        const result = await runMergeDriver(ctx, runner, baseInput);

        // Assert
        expect(result.status === 'clean' && dec(result.bytes)).toBe('REWRITTEN');
      });
    });
  });

  describe('Given the substituted command', () => {
    describe('When the driver runs', () => {
      it('Then it runs with cwd at the work tree and GIT_DIR in the env', async () => {
        // Arrange — a no-op driver (output file keeps its seeded `ours` bytes)
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner();

        // Act
        await runMergeDriver(ctx, runner, { ...baseInput, command: 'tool %P %L' });

        // Assert
        expect(runner.calls[0]?.cwd).toBe(ctx.layout.workDir);
        expect(runner.calls[0]?.env.GIT_DIR).toBe(ctx.layout.gitDir);
        expect(runner.calls[0]?.command).toBe("tool 'f.txt' 7");
      });
    });
  });

  describe('Given a context with an abort signal', () => {
    describe('When the driver runs', () => {
      it('Then the signal is forwarded to the runner', async () => {
        // Arrange
        const controller = new AbortController();
        const ctx = createMemoryContext({ signal: controller.signal });
        const runner = new MemoryCommandRunner(copyBaseToOutput(ctx));

        // Act
        await runMergeDriver(ctx, runner, baseInput);

        // Assert
        expect(runner.calls[0]?.signal).toBe(controller.signal);
      });
    });
  });

  describe('Given a context without an abort signal', () => {
    describe('When the driver runs', () => {
      it('Then no signal is set on the request', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const runner = new MemoryCommandRunner(copyBaseToOutput(ctx));

        // Act
        await runMergeDriver(ctx, runner, baseInput);

        // Assert — the request omits the `signal` key entirely (conditional
        // spread), not a present `signal: undefined`.
        const request = runner.calls[0];
        expect(request).toBeDefined();
        expect(request !== undefined && 'signal' in request).toBe(false);
      });
    });
  });
});
