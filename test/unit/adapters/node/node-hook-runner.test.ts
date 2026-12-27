import { EventEmitter } from 'node:events';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  type HookRunnerOps,
  NodeHookRunner,
} from '../../../../src/adapters/node/node-hook-runner.js';
import type { HookName } from '../../../../src/domain/hooks/index.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { HookRequest, HookResult } from '../../../../src/ports/hook-runner.js';

/**
 * Controllable fake child process. Structurally satisfies the `HookChild`
 * surface `NodeHookRunner` consumes; the test drives its events directly.
 */
class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  stdinData: Uint8Array | undefined;
  killed = false;
  readonly stdin = Object.assign(new EventEmitter(), {
    end: (data: Uint8Array): void => {
      this.stdinData = data;
    },
  });

  kill(): void {
    this.killed = true;
  }
}

interface SpawnCall {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const ran = (result: HookResult): Extract<HookResult, { kind: 'ran' }> => {
  if (result.kind !== 'ran') throw new Error(`expected a ran result, got ${result.kind}`);
  return result;
};

const baseRequest = (name: HookName, over: Partial<HookRequest> = {}): HookRequest => ({
  name,
  hooksDir: '/repo/.git/hooks',
  workDir: '/repo',
  gitDir: '/repo/.git',
  args: [],
  stdin: '',
  ...over,
});

const makeHarness = (
  opts: { readonly platform?: NodeJS.Platform; readonly stat?: HookRunnerOps['stat'] } = {},
): { runner: NodeHookRunner; child: FakeChild; calls: SpawnCall[] } => {
  const child = new FakeChild();
  const calls: SpawnCall[] = [];
  const ops: HookRunnerOps = {
    stat: opts.stat ?? (() => Promise.resolve({ mode: 0o755, isFile: () => true })),
    spawn: (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd, env: options.env });
      return child;
    },
  };
  return { runner: new NodeHookRunner(opts.platform ?? 'linux', ops), child, calls };
};

/**
 * Invoke `run`, wait for `isRunnable` + the spawn executor to register the
 * child listeners, then let `interact` drive the fake child's events.
 */
const runWithChild = async (
  runner: NodeHookRunner,
  child: FakeChild,
  request: HookRequest,
  interact: (child: FakeChild) => void,
): Promise<HookResult> => {
  const pending = runner.run(request);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  interact(child);
  return pending;
};

describe('adapters/node NodeHookRunner — isRunnable', () => {
  describe('Given a hook that is not runnable', () => {
    describe('When run', () => {
      it.each([
        {
          platform: 'linux' as const,
          stat: () => Promise.reject(new Error('ENOENT')),
          label: 'stat rejects (no such file) resolves skipped',
        },
        {
          platform: 'linux' as const,
          stat: () => Promise.resolve({ mode: 0o755, isFile: () => false }),
          label: 'the path is not a regular file, resolves skipped',
        },
        {
          platform: 'linux' as const,
          stat: () => Promise.resolve({ mode: 0o644, isFile: () => true }),
          label: 'a regular file has no executable bit on POSIX, resolves skipped',
        },
      ])('Then $label', async ({ stat, platform }) => {
        // Arrange
        const { runner } = makeHarness({ stat, platform });

        // Act & Assert
        expect(await runner.run(baseRequest('pre-commit'))).toEqual({ kind: 'skipped' });
      });
    });
  });

  describe('Given a regular file with no executable bit on Windows', () => {
    describe('When run', () => {
      it('Then the hook is spawned', async () => {
        // Arrange — Windows has no executable bit (R-068).
        const { runner, child, calls } = makeHarness({
          platform: 'win32',
          stat: () => Promise.resolve({ mode: 0o644, isFile: () => true }),
        });

        // Act
        const result = await runWithChild(runner, child, baseRequest('pre-commit'), (c) => {
          c.emit('close', 0);
        });

        // Assert
        expect(calls).toHaveLength(1);
        expect(ran(result).exitCode).toBe(0);
      });
    });
  });
});

describe('adapters/node NodeHookRunner — find', () => {
  describe('Given an executable regular file', () => {
    describe('When find', () => {
      it('Then it resolves true for the hook path it stats', async () => {
        // Arrange
        const statted: string[] = [];
        const { runner: sut } = makeHarness({
          stat: (path) => {
            statted.push(path);
            return Promise.resolve({ mode: 0o755, isFile: () => true });
          },
        });

        // Act
        const result = await sut.find({ name: 'prepare-commit-msg', hooksDir: '/h' });

        // Assert
        expect(result).toBe(true);
        expect(statted).toEqual([nodePath.join('/h', 'prepare-commit-msg')]);
      });
    });
  });

  describe('Given a hook that is not runnable', () => {
    describe('When find', () => {
      it.each([
        {
          stat: () => Promise.reject(new Error('ENOENT')),
          label: 'stat rejects (no such file) resolves false',
        },
        {
          stat: () => Promise.resolve({ mode: 0o755, isFile: () => false }),
          label: 'the path is a directory, resolves false',
        },
        {
          stat: () => Promise.resolve({ mode: 0o644, isFile: () => true }),
          label: 'a regular file has no executable bit on POSIX, resolves false',
        },
      ])('Then $label', async ({ stat }) => {
        // Arrange
        const { runner: sut } = makeHarness({ stat, platform: 'linux' });

        // Act
        const result = await sut.find({ name: 'prepare-commit-msg', hooksDir: '/h' });

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a regular file with no executable bit on Windows', () => {
    describe('When find', () => {
      it('Then it resolves true', async () => {
        // Arrange
        const { runner: sut } = makeHarness({
          platform: 'win32',
          stat: () => Promise.resolve({ mode: 0o644, isFile: () => true }),
        });

        // Act
        const result = await sut.find({ name: 'prepare-commit-msg', hooksDir: '/h' });

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('adapters/node NodeHookRunner — spawn wiring', () => {
  describe('Given an executable hook', () => {
    describe('When run', () => {
      it('Then spawn receives the path, args, cwd and git env', async () => {
        // Arrange
        const { runner, child, calls } = makeHarness();

        // Act
        await runWithChild(
          runner,
          child,
          baseRequest('pre-push', { args: ['origin', 'url'], stdin: 'payload' }),
          (c) => {
            c.emit('close', 0);
          },
        );

        // Assert
        // `run` joins hooksDir + name with `nodePath.join`, so the separator is
        // platform-native — compute the expectation the same way.
        expect(calls[0]?.command).toBe(nodePath.join('/repo/.git/hooks', 'pre-push'));
        expect(calls[0]?.args).toEqual(['origin', 'url']);
        expect(calls[0]?.cwd).toBe('/repo');
        expect(calls[0]?.env['GIT_DIR']).toBe('/repo/.git');
        expect(calls[0]?.env['GIT_INDEX_FILE']).toBe('/repo/.git/index');
        expect(child.stdinData).toEqual(encode('payload'));
      });
    });
  });

  describe('Given a stdin naming a ref with a byte that is not UTF-8', () => {
    describe('When run', () => {
      it('Then the child is fed that byte', async () => {
        // Arrange
        const { runner: sut, child } = makeHarness();

        // Act
        await runWithChild(
          sut,
          child,
          baseRequest('pre-push', { stdin: 'refs/heads/caf\uDCE9\n' }),
          (c) => {
            c.emit('close', 0);
          },
        );

        // Assert
        expect(Array.from(child.stdinData ?? [])).toEqual([
          ...encode('refs/heads/caf'),
          0xe9,
          0x0a,
        ]);
      });
    });
  });

  describe('Given a hook that exits 0 with output', () => {
    describe('When run', () => {
      it('Then stdout and stderr are captured', async () => {
        // Arrange
        const { runner, child } = makeHarness();

        // Act
        const result = ran(
          await runWithChild(runner, child, baseRequest('pre-commit'), (c) => {
            c.stdout.emit('data', Buffer.from('out-text'));
            c.stderr.emit('data', Buffer.from('err-text'));
            c.emit('close', 0);
          }),
        );

        // Assert
        expect(result).toEqual({
          kind: 'ran',
          exitCode: 0,
          stdout: 'out-text',
          stderr: 'err-text',
        });
      });
    });
  });

  describe('Given a hook whose outcome is reported via exitCode', () => {
    describe('When run', () => {
      it.each([
        {
          interact: (c: FakeChild) => {
            c.emit('close', 7);
          },
          expectedExitCode: 7,
          label: 'a non-zero close code reports that exit code',
        },
        {
          interact: (c: FakeChild) => {
            c.emit('close', null);
          },
          expectedExitCode: 128,
          label: 'a null close code (signal-killed) reports exit code 128',
        },
        {
          interact: (c: FakeChild) => {
            c.emit('error', new Error('boom'));
            c.emit('close', 0);
          },
          expectedExitCode: 126,
          label: 'error firing before close makes the error result win (resolve is idempotent)',
        },
        {
          interact: (c: FakeChild) => {
            c.emit('close', 4);
            c.emit('error', new Error('boom'));
          },
          expectedExitCode: 4,
          label: 'close firing before error makes the close result win',
        },
      ])('Then $label', async ({ interact, expectedExitCode }) => {
        // Arrange
        const { runner, child } = makeHarness();

        // Act
        const result = ran(await runWithChild(runner, child, baseRequest('pre-commit'), interact));

        // Assert
        expect(result.exitCode).toBe(expectedExitCode);
      });
    });
  });

  describe('Given the spawn emits an error', () => {
    describe('When run', () => {
      it('Then exit code 126 with the error text is reported', async () => {
        // Arrange
        const { runner, child } = makeHarness();

        // Act
        const result = ran(
          await runWithChild(runner, child, baseRequest('pre-commit'), (c) => {
            c.emit('error', new Error('spawn ENOENT'));
          }),
        );

        // Assert
        expect(result.exitCode).toBe(126);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('spawn ENOENT');
      });
    });
  });

  describe('Given a hook that emits more than the output cap', () => {
    describe('When run', () => {
      it('Then captured stdout is bounded', async () => {
        // Arrange
        const { runner, child } = makeHarness();

        // Act — three chunks: under cap, crossing the cap, then past it.
        const result = ran(
          await runWithChild(runner, child, baseRequest('pre-commit'), (c) => {
            c.stdout.emit('data', Buffer.alloc(700_000, 0x78));
            c.stdout.emit('data', Buffer.alloc(700_000, 0x79));
            c.stdout.emit('data', Buffer.alloc(50_000, 0x7a));
            c.emit('close', 0);
          }),
        );

        // Assert — capped at exactly 1 MiB.
        expect(result.stdout.length).toBe(1024 * 1024);
      });
    });
  });

  describe('Given a hook that errors on stdin (EPIPE)', () => {
    describe('When run', () => {
      it('Then it still resolves', async () => {
        // Arrange
        const { runner, child } = makeHarness();

        // Act — the hook closes stdin early; the stdin error must be swallowed.
        const result = await runWithChild(runner, child, baseRequest('pre-commit'), (c) => {
          c.stdin.emit('error', new Error('EPIPE'));
          c.emit('close', 0);
        });

        // Assert
        expect(ran(result).exitCode).toBe(0);
      });
    });
  });
});

describe('adapters/node NodeHookRunner — paths a spawn would change', () => {
  describe('Given a runnable hook and one path holding a byte that is not UTF-8', () => {
    describe('When run', () => {
      it.each([
        { label: 'work directory', over: { workDir: '/w\uDCE9' } },
        { label: 'git directory', over: { gitDir: '/w\uDCE9/.git' } },
        { label: 'hooks directory', over: { hooksDir: '/w\uDCE9/hooks' } },
      ])('Then the hook does not start for the $label', async ({ over }) => {
        // Arrange
        const { runner: sut, child, calls } = makeHarness();

        // Act
        const result = await runWithChild(sut, child, baseRequest('pre-commit', over), (c) => {
          c.emit('close', 0);
        });

        // Assert
        expect(result).toEqual({
          kind: 'ran',
          exitCode: 126,
          stdout: '',
          stderr: 'cannot run the hook: a path holds a byte that is not UTF-8',
        });
        expect(calls).toEqual([]);
      });
    });
  });

  describe('Given no runnable hook and a work directory holding a byte that is not UTF-8', () => {
    describe('When run', () => {
      it('Then the hook is skipped', async () => {
        // Arrange
        const { runner: sut } = makeHarness({ stat: () => Promise.reject(new Error('ENOENT')) });

        // Act
        const result = await sut.run(baseRequest('pre-commit', { workDir: '/w\uDCE9' }));

        // Assert
        expect(result).toEqual({ kind: 'skipped' });
      });
    });
  });

  describe('Given a runnable hook whose paths a spawn keeps', () => {
    describe('When run', () => {
      it.each([
        {
          label: 'an argument holds a byte that is not UTF-8',
          over: { args: ['refs/heads/caf\uDCE9'] },
        },
        { label: 'the work directory holds a real U+FFFD', over: { workDir: '/w\uFFFD' } },
      ])('Then the hook starts when $label', async ({ over }) => {
        // Arrange
        const { runner: sut, child, calls } = makeHarness();

        // Act
        const result = await runWithChild(sut, child, baseRequest('pre-commit', over), (c) => {
          c.emit('close', 0);
        });

        // Assert
        expect(ran(result).exitCode).toBe(0);
        expect(calls).toHaveLength(1);
      });
    });
  });
});

describe('adapters/node NodeHookRunner — abort handling', () => {
  describe('Given a signal already aborted', () => {
    describe('When run', () => {
      it('Then the child is killed', async () => {
        // Arrange
        const controller = new AbortController();
        controller.abort();
        const { runner, child } = makeHarness();

        // Act
        await runWithChild(
          runner,
          child,
          baseRequest('pre-commit', { signal: controller.signal }),
          (c) => {
            c.emit('close', null);
          },
        );

        // Assert
        expect(child.killed).toBe(true);
      });
    });
  });

  describe('Given a signal that aborts mid-run', () => {
    describe('When the signal fires', () => {
      it('Then the child is killed', async () => {
        // Arrange
        const controller = new AbortController();
        const { runner, child } = makeHarness();

        // Act
        await runWithChild(
          runner,
          child,
          baseRequest('pre-commit', { signal: controller.signal }),
          (c) => {
            controller.abort();
            c.emit('close', null);
          },
        );

        // Assert
        expect(child.killed).toBe(true);
      });
    });
  });

  describe('Given no signal', () => {
    describe('When run', () => {
      it('Then the child is not killed', async () => {
        // Arrange
        const { runner, child } = makeHarness();

        // Act
        await runWithChild(runner, child, baseRequest('pre-commit'), (c) => {
          c.emit('close', 0);
        });

        // Assert
        expect(child.killed).toBe(false);
      });
    });
  });

  describe('Given a signal', () => {
    describe('When the hook completes before any abort', () => {
      it('Then a later abort does not kill the child', async () => {
        // Arrange
        const controller = new AbortController();
        const { runner, child } = makeHarness();

        // Act — the hook finishes, then the signal aborts afterwards.
        await runWithChild(
          runner,
          child,
          baseRequest('pre-commit', { signal: controller.signal }),
          (c) => {
            c.emit('close', 0);
          },
        );
        controller.abort();

        // Assert — `finish` removed the abort listener, so the late abort is inert.
        expect(child.killed).toBe(false);
      });
    });
  });
});
