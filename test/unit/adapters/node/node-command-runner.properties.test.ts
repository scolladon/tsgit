/**
 * Property test for what a start hands the system: Node spells a byte that is
 * not UTF-8 as U+FFFD, so a request that holds one where a path can stand
 * never starts, and every other request starts with its own words.
 */
import { EventEmitter } from 'node:events';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../../../src/adapters/node/node-command-runner.js';
import { decodeEscapingInvalid, hasEscapedBytes } from '../../../../src/domain/objects/encoding.js';
import type { CommandRequest } from '../../../../src/ports/command-runner.js';

const NUM_RUNS = 200;
const NOT_STARTED = 127;

class FakeChild extends EventEmitter {
  readonly stdin = Object.assign(new EventEmitter(), { write: () => {}, end: () => {} });
  readonly stdout = Object.assign(new EventEmitter(), { pause: () => {}, resume: () => {} });
  readonly stderr = null;
  kill(): void {}
}

/** Runs `request` with children that exit at once: its exit code, and the words of each start. */
const startsOf = async (request: CommandRequest) => {
  const starts: ReadonlyArray<string | undefined>[] = [];
  const runner = new NodeCommandRunner('linux', {
    spawn: (command: string, args: ReadonlyArray<string>, options) => {
      const child = new FakeChild();
      starts.push([options.cwd, options.env.GIT_DIR, command, ...args]);
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
    env: {},
    cwd: () => '/',
    isFile: () => true,
  });
  const { exitCode } = await runner.run(request);
  return { exitCode, starts };
};

/** The text of arbitrary bytes, half of them ASCII only. */
const arbText = (): fc.Arbitrary<string> =>
  fc.oneof(fc.string({ maxLength: 8 }), fc.uint8Array({ maxLength: 8 }).map(decodeEscapingInvalid));

const arbRequest = (): fc.Arbitrary<Required<Pick<CommandRequest, 'args'>> & CommandRequest> =>
  fc.record({
    command: arbText(),
    args: fc.array(arbText(), { maxLength: 4 }),
    cwd: arbText(),
    env: fc.record({ GIT_DIR: arbText() }),
  });

describe('Given an arbitrary request that names its arguments', () => {
  describe('When it is run', () => {
    it('Then it starts with its own words, or never when one holds an escape', async () => {
      // Arrange
      const sut = startsOf;

      // Act + Assert
      await fc.assert(
        fc.asyncProperty(arbRequest(), async (request) => {
          const words = [request.cwd, request.env.GIT_DIR, request.command, ...request.args];
          const refused = words.some((word) => word !== undefined && hasEscapedBytes(word));
          expect(await sut(request)).toStrictEqual(
            refused ? { exitCode: NOT_STARTED, starts: [] } : { exitCode: 0, starts: [words] },
          );
        }),
        { numRuns: NUM_RUNS },
      );
    });
  });
});
