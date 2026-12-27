/**
 * Cross-tool interop — a configured `ignore` mode never hides, from a command that removes a checkout,
 * what a submodule inside it holds.
 *
 * @proves
 *   surface:        submodule.deinit
 *   bucket:         cross-tool-interop
 *   unique:         the check before a removal overrides every configured submodule ignore mode, as git's does
 *   interopSurface: submodule, rm, worktree
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { root, seedSite } from './raw-worktree-path-fixtures.js';
import { DATED_ENV } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

const exitOf = (site: string, script: string): number | null =>
  spawnSync('sh', ['-c', `raw="$(printf 'f\\351')"\n${script}`], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  }).status;

interface Command {
  readonly command: string;
  /** Checks the superproject `../mid`, which has the submodule `in`, out at `checkout`. */
  readonly prepare: string;
  readonly checkout: string;
  readonly theirs: string;
  readonly ours: (repo: Repository, site: string) => Promise<unknown>;
}

const LOCAL = 'git -c protocol.file.allow=always submodule --quiet';

const AS_SUBMODULE = `${LOCAL} add "$(cd ../mid && pwd)" sub && git commit -q -m sub`;

const COMMANDS: ReadonlyArray<Command> = [
  {
    command: 'submodule.deinit',
    prepare: AS_SUBMODULE,
    checkout: 'sub',
    theirs: 'git submodule --quiet deinit sub',
    ours: (repo) => repo.submodule.deinit({ paths: ['sub'] }),
  },
  {
    command: 'rm of a submodule',
    prepare: AS_SUBMODULE,
    checkout: 'sub',
    theirs: 'git rm -q sub',
    ours: (repo) => repo.rm(['sub']),
  },
];

/** git never looks at what the submodule holds here. */
const WORKTREE: Command = {
  command: 'worktree.remove',
  prepare:
    'git pull -q ../mid main --allow-unrelated-histories --no-rebase --no-edit && git worktree add -q --detach ../w',
  checkout: '../w',
  theirs: 'git worktree remove ../w',
  ours: (repo, site) => repo.worktree.remove(path.join(site, 'w')),
};

const FILES = [
  { kind: 'a plain', file: 'plain' },
  ...(process.platform === 'linux' ? [{ kind: 'a raw', file: '$raw' }] : []),
];

const ROWS = ['all', 'untracked', 'dirty'].flatMap((mode) =>
  FILES.map((row) => ({ ...row, mode })),
);

const seed = ({ prepare, checkout }: Command, mode: string, more: string): string => {
  const site = seedSite();
  const script = [
    'set -e',
    'git clone -q . ../inner && git clone -q . ../mid && cd ../mid',
    'git config user.name A && git config user.email a@x',
    `${LOCAL} add "$(cd ../inner && pwd)" in && git config -f .gitmodules submodule.in.ignore ${mode}`,
    'git add . && git commit -q -m in && cd ../repo',
    prepare,
    `cd ${checkout} && ${LOCAL} update --init && ${more}`,
  ].join('\n');
  expect(exitOf(site, script)).toBe(0);
  return site;
};

const hasRefused = async (site: string, { ours }: Command): Promise<boolean> => {
  const repo = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    await ours(repo, site);
    return false;
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
    return true;
  } finally {
    await repo.dispose();
  }
};

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE)('submodule ignore modes before a removal, interop', () => {
  describe.each(ROWS)(
    'Given $kind untracked file in a submodule with ignore = $mode',
    ({ mode, file }) => {
      describe.each(COMMANDS)('When $command would remove what holds it, unforced', (command) => {
        it(
          'Then git and tsgit both refuse and keep it',
          async () => {
            // Arrange
            const added = `echo p > "in/${file}"`;
            const theirs = seed(command, mode, added);
            const ours = seed(command, mode, added);
            const sut = hasRefused;

            // Act
            const result = await sut(ours, command);

            // Assert
            const isKept = `test -e "${command.checkout}/in/${file}"`;
            expect(exitOf(theirs, command.theirs)).not.toBe(0);
            expect(exitOf(theirs, isKept)).toBe(0);
            expect(result).toBe(true);
            expect(exitOf(ours, isKept)).toBe(0);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a worktree with a clean checked-out submodule', () => {
    describe('When worktree.remove runs, unforced', () => {
      it(
        'Then git and tsgit both refuse, whatever the submodule holds',
        async () => {
          // Arrange
          const theirs = seed(WORKTREE, 'all', ':');
          const ours = seed(WORKTREE, 'all', ':');
          const sut = hasRefused;

          // Act
          const result = await sut(ours, WORKTREE);

          // Assert
          const isKept = 'test -e ../w/in/c';
          expect(exitOf(theirs, WORKTREE.theirs)).not.toBe(0);
          expect(exitOf(theirs, isKept)).toBe(0);
          expect(result).toBe(true);
          expect(exitOf(ours, isKept)).toBe(0);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
