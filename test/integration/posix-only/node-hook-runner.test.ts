/**
 * POSIX-only integration smoke test for `NodeHookRunner`. It spawns real child
 * processes from `#!/bin/sh` hook scripts to prove the real `child_process`
 * integration behaves as the unit test's fake assumes — exhaustive branch
 * coverage lives in `test/unit/adapters/node/node-hook-runner.test.ts`.
 *
 * Shell-script hooks are POSIX-bound (Windows needs a shell on PATH — R-068),
 * so this lives in `posix-only/` rather than the unit suite.
 *
 * @proves
 *   surface: hookRunner
 *   bucket:  real-process
 *   unique:  NodeHookRunner spawns real /bin/sh hook scripts and captures exit code, stdin, stdout
 */
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NodeHookRunner } from '../../../src/adapters/node/node-hook-runner.js';
import type { HookName } from '../../../src/domain/hooks/index.js';
import type { HookRequest, HookResult } from '../../../src/ports/hook-runner.js';

const ran = (result: HookResult): Extract<HookResult, { kind: 'ran' }> => {
  if (result.kind !== 'ran') throw new Error(`expected a ran result, got ${result.kind}`);
  return result;
};

describe('NodeHookRunner (POSIX real-process smoke)', () => {
  let root: string;
  let hooksDir: string;
  let workDir: string;
  let gitDir: string;

  beforeEach(async () => {
    root = await fsPromises.realpath(
      await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-hook-')),
    );
    hooksDir = nodePath.join(root, 'hooks');
    workDir = nodePath.join(root, 'work');
    gitDir = nodePath.join(workDir, '.git');
    await fsPromises.mkdir(hooksDir);
    await fsPromises.mkdir(workDir);
    await fsPromises.mkdir(gitDir);
  });

  afterEach(async () => {
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  const writeHook = async (
    name: HookName,
    body: string,
    options: { readonly exec?: boolean } = {},
  ): Promise<void> => {
    const path = nodePath.join(hooksDir, name);
    await fsPromises.writeFile(path, body);
    if (options.exec !== false) await fsPromises.chmod(path, 0o755);
  };

  const request = (name: HookName, over: Partial<HookRequest> = {}): HookRequest => ({
    name,
    hooksDir,
    workDir,
    gitDir,
    args: [],
    stdin: '',
    ...over,
  });

  const skippedCases: ReadonlyArray<{ label: string; setup: () => Promise<void> }> = [
    { label: 'no hook file', setup: async () => {} },
    {
      label: 'a hook file with no executable bit',
      setup: async () => writeHook('pre-commit', '#!/bin/sh\nexit 0\n', { exec: false }),
    },
  ];

  describe.skipIf(process.platform !== 'linux')(
    'Given a runnable hook in a directory whose name is not UTF-8',
    () => {
      describe('When run', () => {
        it('Then it is found, and answers the exit code of a hook that cannot start', async () => {
          // Arrange
          const rawDir = Buffer.from(`${root}/h\xE9`, 'latin1');
          await fsPromises.mkdir(rawDir);
          const script = Buffer.concat([rawDir, Buffer.from('/pre-commit')]);
          await fsPromises.writeFile(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
          const sut = new NodeHookRunner();

          // Act
          const result = await sut.run(request('pre-commit', { hooksDir: `${root}/h\uDCE9` }));

          // Assert
          expect(result).toStrictEqual({
            kind: 'ran',
            exitCode: 126,
            stdout: '',
            stderr: 'cannot run the hook: a path holds a byte that is not UTF-8',
          });
        });
      });
    },
  );

  describe('Given a hook that cannot run (missing file or non-executable), When run', () => {
    it.each(skippedCases)('Then $label resolves skipped', async ({ setup }) => {
      // Arrange
      await setup();

      // Act
      const result = await new NodeHookRunner().run(request('pre-commit'));

      // Assert
      expect(result).toEqual({ kind: 'skipped' });
    });
  });

  describe('Given an executable hook that exits 0, When run', () => {
    it('Then it resolves ran with exit code 0', async () => {
      // Arrange
      await writeHook('pre-commit', '#!/bin/sh\nexit 0\n');

      // Act
      const result = await new NodeHookRunner().run(request('pre-commit'));

      // Assert
      expect(result).toMatchObject({ kind: 'ran', exitCode: 0 });
    });
  });

  describe('Given a hook that exits non-zero and writes stderr, When run', () => {
    it('Then the exit code and stderr are captured', async () => {
      // Arrange
      await writeHook('pre-commit', '#!/bin/sh\necho oops >&2\nexit 3\n');

      // Act
      const result = ran(await new NodeHookRunner().run(request('pre-commit')));

      // Assert
      expect(result.exitCode).toBe(3);
      expect(result.stderr).toContain('oops');
    });
  });

  describe('Given a stdin payload, When run', () => {
    it('Then the hook receives it on stdin', async () => {
      // Arrange — `cat` echoes stdin straight back to stdout.
      await writeHook('pre-push', '#!/bin/sh\ncat\n');

      // Act
      const result = ran(
        await new NodeHookRunner().run(request('pre-push', { stdin: 'refs-line\n' })),
      );

      // Assert
      expect(result.stdout).toBe('refs-line\n');
    });
  });

  describe('Given positional args, When run', () => {
    it('Then the hook receives them in order', async () => {
      // Arrange
      await writeHook('commit-msg', '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n');

      // Act
      const result = ran(
        await new NodeHookRunner().run(request('commit-msg', { args: ['one', 'two'] })),
      );

      // Assert
      expect(result.stdout).toBe('one\ntwo\n');
    });
  });

  describe('Given a hook, When run', () => {
    it('Then GIT_DIR and GIT_INDEX_FILE are set and cwd is the working tree', async () => {
      // Arrange
      await writeHook(
        'pre-commit',
        '#!/bin/sh\necho "$GIT_DIR"\necho "$GIT_INDEX_FILE"\ntouch cwd-marker\n',
      );

      // Act
      const result = ran(await new NodeHookRunner().run(request('pre-commit')));

      // Assert
      expect(result.stdout).toBe(`${gitDir}\n${gitDir}/index\n`);
      await expect(fsPromises.stat(nodePath.join(workDir, 'cwd-marker'))).resolves.toBeDefined();
    });
  });
});
