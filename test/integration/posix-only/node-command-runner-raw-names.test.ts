/**
 * Linux-only: real commands started beside a file whose name is not UTF-8 and the U+FFFD file Node
 * would name in its place. APFS refuses such a name; the unit suite of the runner covers every host.
 *
 * @proves
 *   surface: commandRunner
 *   bucket:  platform-only
 *   unique:  a real command never reads the U+FFFD neighbour of a raw argument; a shell command line does
 */
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../../src/adapters/node/node-command-runner.js';
import type { CommandRequest } from '../../../src/ports/command-runner.js';

describe.skipIf(process.platform !== 'linux')('NodeCommandRunner, names that are not UTF-8', () => {
  let root: string;

  /** The exit code of `request`, and what it wrote. */
  const outcomeOf = async (request: Pick<CommandRequest, 'command' | 'args'>) => {
    const { exitCode, stdout } = await new NodeCommandRunner().run({
      ...request,
      cwd: root,
      env: {},
    });
    return { exitCode, stdout: Buffer.from(stdout ?? []).toString() };
  };

  beforeEach(async () => {
    const made = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-raw-command-'));
    root = await fsPromises.realpath(made);
    const mode = 0o755;
    await fsPromises.writeFile(Buffer.from(`${root}/s\xE9`, 'latin1'), 'echo raw', { mode });
    await fsPromises.writeFile(`${root}/s\uFFFD`, 'echo neighbour', { mode });
  });

  afterEach(async () => {
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  describe('Given a raw file beside the one that has its U+FFFD spelling', () => {
    describe('When the raw one is an argument', () => {
      it('Then the command does not start', async () => {
        // Arrange
        const sut = outcomeOf;

        // Act
        const result = await sut({ command: 'cat', args: [`${root}/s\uDCE9`] });

        // Assert
        expect(result).toStrictEqual({ exitCode: 127, stdout: '' });
      });
    });

    describe('When a shell command line names the raw one', () => {
      it('Then the line is text, and names the neighbour', async () => {
        // Arrange
        const sut = outcomeOf;

        // Act
        const result = await sut({ command: `sh ${root}/s\uDCE9` });

        // Assert
        expect(result).toStrictEqual({ exitCode: 0, stdout: 'neighbour\n' });
      });
    });
  });
});
