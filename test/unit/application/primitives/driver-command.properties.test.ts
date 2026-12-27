import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { runFilterProcess } from '../../../../src/application/primitives/internal/run-filter-process.js';
import { runFilterDriver } from '../../../../src/application/primitives/run-filter-driver.js';
import { runMergeDriver } from '../../../../src/application/primitives/run-merge-driver.js';
import type { FilePath } from '../../../../src/domain/objects/object-id.js';
import type { CommandRunner } from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';

const OURS = Uint8Array.from([0x6f]);
const NOT_FOUND = { ok: false, exitCode: 127 };

interface Driver {
  readonly driver: string;
  readonly run: (ctx: Context, runner: CommandRunner, command: string) => Promise<unknown>;
  /** What it answers for a command the shell cannot find. */
  readonly notStarted: unknown;
}

const DRIVERS: ReadonlyArray<Driver> = [
  {
    driver: 'a filter',
    run: (ctx, runner, command) => runFilterDriver(ctx, runner, command, OURS),
    notStarted: NOT_FOUND,
  },
  {
    driver: 'a filter process',
    run: (ctx, runner, command) =>
      runFilterProcess(ctx, runner, command, {
        capability: 'clean',
        path: 'a' as FilePath,
        bytes: OURS,
      }),
    notStarted: NOT_FOUND,
  },
  {
    driver: 'a merge driver',
    run: (ctx, runner, command) =>
      runMergeDriver(ctx, runner, {
        command,
        base: undefined,
        ours: OURS,
        theirs: OURS,
        path: 'a' as FilePath,
        markerSize: 7,
        labels: { ours: 'HEAD', theirs: 'other', base: 'base' },
      }),
    notStarted: { status: 'conflict', conflictType: 'content', markedBytes: OURS },
  },
];

/** A runner that refuses to be asked anything. */
const UNREACHABLE: CommandRunner = {
  run: () => Promise.reject(new Error('the command ran')),
  spawn: () => {
    throw new Error('the command started');
  },
};

const escapedByte = fc
  .integer({ min: 0x80, max: 0xff })
  .map((byte) => String.fromCharCode(0xdc00 + byte));

/** A command line with one or more bytes that are not UTF-8 anywhere in it, placeholders among the rest. */
const rawCommand = fc
  .tuple(
    fc.array(fc.constantFrom('/bin/tool', ' ', '%A', '%P', '\uFFFD', '"', 'é'), { maxLength: 5 }),
    fc.array(escapedByte, { minLength: 1, maxLength: 3 }),
    fc.array(fc.constantFrom('x', ' ', '%B', '%Y', '\uFFFD'), { maxLength: 5 }),
  )
  .map((parts) => parts.flat().join(''));

const CASES = ['/opt/caf\uDCE9/tool %A', 'tool --name=\uDCE9', '\uDCE9'];

describe.each(DRIVERS)(
  'Given $driver whose configured command holds a byte that is not UTF-8',
  ({ run, notStarted }) => {
    describe('When it is asked for', () => {
      it.each(CASES)('Then %j answers as a command that could not start', async (command) => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = run;

        // Act
        const result = await sut(ctx, UNREACHABLE, command);

        // Assert
        expect(result).toStrictEqual(notStarted);
      });

      it('Then no such command is ever handed to the runner', async () => {
        await fc.assert(
          fc.asyncProperty(rawCommand, async (command) => {
            // Arrange
            const ctx = createMemoryContext();
            const sut = run;

            // Act
            const result = await sut(ctx, UNREACHABLE, command);

            // Assert
            expect(result).toStrictEqual(notStarted);
          }),
          { numRuns: 100 },
        );
      });
    });
  },
);

describe('Given a merge driver whose command holds no such byte', () => {
  describe('When a label and the path put one in its command line', () => {
    it('Then the driver runs with that line', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const lines: string[] = [];
      const runner: CommandRunner = {
        run: async ({ command }) => {
          lines.push(command);
          return { exitCode: 0 };
        },
      };
      const sut = runMergeDriver;

      // Act
      const result = await sut(ctx, runner, {
        command: 'tool %P %Y',
        base: undefined,
        ours: OURS,
        theirs: OURS,
        path: 'p\uDCE9' as FilePath,
        markerSize: 7,
        labels: { ours: 'HEAD', theirs: 't\uDCE8', base: 'base' },
      });

      // Assert
      expect(result.status).toBe('clean');
      expect(lines).toStrictEqual(["tool 'p\uDCE9' 't\uDCE8'"]);
    });
  });
});
