/**
 * @proves
 *   surface: vitestTempRoot.lifecycle
 *   bucket:  coverage-gap
 *   unique:  one temp root per vitest process, removed at the end of the run and swept by the next run after a SIGKILL; only spawned runs can observe it
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runRootPid } from '../../temp-run-root.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
// The entry file, not `.bin/vitest`: the signal must reach the vitest process
// itself, whose pid names the root.
const VITEST_ENTRY = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const FIXTURE_CONFIG = path.join(
  REPO_ROOT,
  'tooling',
  'test',
  'fixtures',
  'temp-root',
  'vitest.config.ts',
);
// Above every pid_max in use, so no process can own it.
const DEAD_PID = 4_194_305;

const SPAWN_KILL_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 150_000;

type FixtureProject = 'passing' | 'failing' | 'waiting';

let sandbox: string;
let base: string;
let reports: string;
let children: ChildProcess[];

const track = (child: ChildProcess): ChildProcess => {
  children.push(child);
  return child;
};

const isRunning = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null;

const stop = async (child: ChildProcess): Promise<void> => {
  if (!isRunning(child)) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
};

beforeEach(async () => {
  sandbox = await mkdtemp(path.join(os.tmpdir(), 'tsgit-vitest-temp-root-'));
  base = path.join(sandbox, 'tmp');
  reports = path.join(sandbox, 'reports');
  children = [];
  await mkdir(base);
  await mkdir(reports);
});

afterEach(async () => {
  await Promise.all(children.map(stop));
  await rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const startVitest = (...projects: readonly FixtureProject[]): ChildProcess =>
  track(
    spawn(
      process.execPath,
      [
        VITEST_ENTRY,
        'run',
        '--config',
        FIXTURE_CONFIG,
        ...projects.flatMap((name) => ['--project', name]),
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TMPDIR: base,
          TMP: base,
          TEMP: base,
          TEMP_ROOT_REPORT_DIR: reports,
        },
        stdio: 'ignore',
        timeout: SPAWN_KILL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
    ),
  );

const runVitest = async (...projects: readonly FixtureProject[]): Promise<number | null> => {
  const [code] = await once(startVitest(...projects), 'exit');
  return code as number | null;
};

/** The directory the fixture test of `project` created and left behind. */
const leftBy = (project: FixtureProject): Promise<string> =>
  readFile(path.join(reports, project), 'utf8');

const rootOf = (left: string): string => path.basename(path.dirname(left));

// Vitest keeps a transform directory of its own next to the roots.
const runRoots = async (): Promise<readonly string[]> =>
  (await readdir(base)).filter((name) => name.startsWith('tsgit-run-'));

describe('the vitest temp root (integration)', () => {
  describe('Given this suite, running under the config of the repository', () => {
    describe('When a test asks for the temp directory', () => {
      it('Then it gets a run root', () => {
        // Arrange
        const sut = os.tmpdir;

        // Act
        const result = sut();

        // Assert
        expect(runRootPid(path.basename(result))).toBeGreaterThan(0);
      });
    });
  });

  describe('Given a run with a passing and a failing project that both leave a directory', () => {
    describe('When the run ends', () => {
      it(
        'Then both saw one same root, it is gone, and the exit code is that of the failure',
        async () => {
          // Arrange
          const sut = runVitest;

          // Act
          const code = await sut('passing', 'failing');

          // Assert
          const passing = await leftBy('passing');
          const failing = await leftBy('failing');
          expect(path.dirname(path.dirname(passing))).toBe(base);
          expect(rootOf(passing)).toMatch(/^tsgit-run-/);
          expect(rootOf(failing)).toBe(rootOf(passing));
          expect(await runRoots()).toEqual([]);
          expect(code).toBe(1);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('Given a run killed while its test waits', () => {
    describe('When the next run starts and ends', () => {
      it(
        'Then the root the kill left is gone too',
        async () => {
          // Arrange
          const killed = startVitest('waiting');
          const left = await vi.waitFor(
            async () => {
              const reported = await leftBy('waiting');
              expect(reported).not.toBe('');
              return reported;
            },
            { timeout: SPAWN_KILL_TIMEOUT_MS, interval: 50 },
          );
          await stop(killed);
          const rootsAfterKill = await runRoots();
          const sut = runVitest;

          // Act
          const code = await sut('passing');

          // Assert
          expect(killed.signalCode).toBe('SIGKILL');
          expect(rootsAfterKill).toEqual([rootOf(left)]);
          expect(runRootPid(rootOf(left))).toBe(killed.pid);
          expect(await runRoots()).toEqual([]);
          expect(code).toBe(0);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('Given the root of a live process and a symlink named like a dead root', () => {
    describe('When a run starts and ends', () => {
      it(
        'Then both remain, and so does the target of the symlink',
        async () => {
          // Arrange
          const live = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']));
          await once(live, 'spawn');
          const liveRoot = `tsgit-run-${live.pid}-aaaaaa`;
          const link = `tsgit-run-${DEAD_PID}-bbbbbb`;
          const target = path.join(sandbox, 'target');
          await mkdir(path.join(base, liveRoot));
          await mkdir(target);
          await writeFile(path.join(target, 'keep.txt'), 'keep me');
          await symlink(target, path.join(base, link), 'dir');
          const sut = runVitest;

          // Act
          const code = await sut('passing');

          // Assert
          expect(code).toBe(0);
          expect([...(await runRoots())].sort()).toEqual([liveRoot, link].sort());
          expect(await readdir(target)).toEqual(['keep.txt']);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });
});
