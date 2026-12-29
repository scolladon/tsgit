/**
 * Cross-tool interop — a submodule read through its `.git`, under names and paths that hold
 * control characters.
 *
 * @proves
 *   surface:        rm, fsck
 *   bucket:         cross-tool-interop
 *   unique:         removing a submodule leaves git's directories, index, config and module repository
 *   interopSurface: submodule
 */
import { symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fsck } from '../../src/application/commands/fsck.js';
import { type RmOptions, rm } from '../../src/application/commands/rm.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { write } from './rebase-patch-fixtures.js';
import {
  embedded,
  FIRST,
  NAMES,
  outsideState,
  PEER_URL,
  registered,
  removeSites,
  runBoth,
  SAFE_NAMES,
  SECOND,
  type Sub,
  spawnGit,
  theirs,
  updated,
} from './submodule-gitfile-fixtures.js';

const ROW_TIMEOUT = 60_000;

const remove =
  (submodulePath: string, options: RmOptions = {}) =>
  (ctx: Context) =>
    rm(ctx, [submodulePath], options);

const own = (name: string): Sub => ({ name, path: name });

/** git cannot check out a name that ends in a CR: such a submodule stays registered only. */
const seeded =
  (sub: Sub) =>
  (dir: string): void =>
    (sub.name.endsWith('\r') ? registered : updated)(dir, [sub]);

/** git names the roots of a history only under `--root`: they are no problem. */
const problemsOf = async (ctx: Context) => {
  const { exitCode, findings } = await fsck(ctx, { strict: true });
  return { exitCode, problems: findings.filter((finding) => finding.type !== 'root') };
};

const DEEP = ['q/f', 'x/y/s', 'd\x01r/f', 'q\r/f'];
const SHALLOW = [...SAFE_NAMES, 'Icon\r', 'q/f\r'].filter((name) => !DEEP.includes(name));
const REGISTRABLE = NAMES.filter((name) => name !== 'n\nl');

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule .git interop', () => {
  afterAll(removeSites);

  describe.each([...DEEP, ...SHALLOW])('Given the submodule %j', (name) => {
    describe('When rm names it', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seeded(own(name)), ['rm', '-q', '--', name], remove(name));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: { removed: [name] } }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['Icon\r', 'n\nl'])('Given a submodule of a plain name at the path %j', (at) => {
    describe('When rm names it', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            (dir) => updated(dir, [{ name: 'plain', path: at }]),
            ['rm', '-q', '--', at],
            remove(at),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: { removed: [at] } }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(REGISTRABLE)('Given a committed .gitmodules naming %j', (name) => {
    describe('When fsck runs strictly', () => {
      it(
        'Then neither tool reports anything',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            (dir) => registered(dir, [own(name)]),
            ['fsck', '--strict'],
            problemsOf,
          );

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: { exitCode: 0, problems: [] } }]);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['t\tb', 'q\r/f', 'e\x1bx'])(
    'Given the submodule %j carrying its own repository',
    (name) => {
      describe('When rm names it', () => {
        it(
          'Then the repository moves and the submodule goes, as in git',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(
              (dir) => embedded(dir, [own(name)]),
              ['rm', '-q', '--', name],
              remove(name),
            );

            // Assert
            expect(result.git.exitCodes).toEqual([0]);
            expect(result.ours.attempts).toEqual([{ result: { removed: [name] } }]);
            expect(result.ours.state).toEqual(result.git.state);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    { name: 'Icon\r', flags: [], options: {} },
    { name: 'Icon\r', flags: ['-f'], options: { force: true } },
    { name: 'q/f\r', flags: [], options: {} },
    { name: 'q/f\r', flags: ['-f'], options: { force: true } },
  ])(
    'Given the submodule $name carrying its own repository, removed with $flags',
    ({ name, flags, options }) => {
      describe('When rm names it', () => {
        it(
          'Then both tools refuse after moving the repository',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(
              (dir) => embedded(dir, [own(name)]),
              ['rm', '-q', ...flags, '--', name],
              remove(name, options),
            );

            // Assert
            expect(result.git.exitCodes).toEqual([128]);
            expect(result.ours.attempts).toEqual([
              { error: { code: 'GITFILE_NOT_A_REPOSITORY', path: `${name}/.git` } },
            ]);
            expect(result.ours.state).toEqual(result.git.state);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  const shorterNameToo = (dir: string): void =>
    updated(dir, [own('a'), { name: 'a\r', path: 'p', pin: SECOND }]);

  describe.each([
    { flags: [], options: {} },
    { flags: ['-f'], options: { force: true } },
  ])(
    'Given a submodule named with a final CR beside the shorter name, removed with $flags',
    ({ flags, options }) => {
      describe('When rm names it', () => {
        it(
          'Then it goes, as in git',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(
              shorterNameToo,
              ['rm', '-q', ...flags, '--', 'p'],
              remove('p', options),
            );

            // Assert
            expect(result.git.exitCodes).toEqual([0]);
            expect(result.ours.attempts).toEqual([{ result: { removed: ['p'] } }]);
            expect(result.ours.state).toEqual(result.git.state);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a repository that a submodule named with a final CR has moved to another commit', () => {
    describe('When rm names the submodule of the shorter name', () => {
      it(
        'Then both tools refuse over local modifications',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(shorterNameToo, ['rm', '-q', '--', 'a'], remove('a'));

          // Assert
          expect(result.git.exitCodes).toEqual([1]);
          expect(result.ours.attempts).toEqual([
            { error: { code: 'RM_LOCAL_MODIFICATIONS', paths: ['a'] } },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { flags: [], options: {} },
    { flags: ['-f'], options: { force: true } },
  ])(
    'Given a submodule named with a final CR whose .git leads nowhere, removed with $flags',
    ({ flags, options }) => {
      const leadingNowhere = (dir: string): void => {
        registered(dir, [{ name: 'a\r', path: 'p' }]);
        const update = spawnGit(dir, ['submodule', '-q', 'update', '--init']);
        expect(update.exitCode).toBe(128);
      };

      describe('When rm names it', () => {
        it(
          'Then both tools refuse the .git file',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(
              leadingNowhere,
              ['rm', '-q', ...flags, '--', 'p'],
              remove('p', options),
            );

            // Assert
            expect(result.git.exitCodes).toEqual([128]);
            expect(result.ours.attempts).toEqual([
              { error: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' } },
            ]);
            expect(result.ours.state).toEqual(result.git.state);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  /** A submodule checked out from a repository beside the superproject, reached as `point` says. */
  const outside =
    (point: (checkout: string) => void) =>
    (dir: string): void => {
      const checkout = path.join(dir, 'p');
      registered(dir, [{ name: 'm', path: 'p' }]);
      theirs(dir, 'submodule', '-q', 'init');
      theirs(path.dirname(dir), 'clone', '-q', PEER_URL, 'outside');
      theirs(path.join(path.dirname(dir), 'outside'), 'checkout', '-q', FIRST);
      point(checkout);
      theirs(checkout, 'checkout', '-q', '-f');
    };

  const outsideOf = (dir: string): ReadonlyArray<string> =>
    outsideState(path.join(path.dirname(dir), 'outside'));

  describe('Given a submodule whose .git file names a repository outside', () => {
    describe('When rm names it', () => {
      it(
        'Then it goes and the outside repository is as git leaves it',
        async () => {
          // Arrange
          const seed = outside((checkout) =>
            write(checkout, '.git', 'gitdir: ../../outside/.git\n'),
          );
          const sut = runBoth;

          // Act
          const result = await sut(seed, ['rm', '-q', '--', 'p'], remove('p'));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: { removed: ['p'] } }]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(outsideOf(result.ours.dir)).toEqual(outsideOf(result.git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a submodule whose .git links to a repository outside', () => {
    describe('When rm names it', () => {
      it(
        'Then the repository moves under the module directory, leaving no file at its old place',
        async () => {
          // Arrange
          const seed = outside((checkout) =>
            symlinkSync('../../outside/.git', path.join(checkout, '.git')),
          );
          const sut = runBoth;

          // Act
          const result = await sut(seed, ['rm', '-q', '--', 'p'], remove('p'));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: { removed: ['p'] } }]);
          expect(result.ours.state).toEqual(result.git.state);
          const gitLeft = outsideOf(result.git.dir);
          const pointer = gitLeft.filter((entry) => entry.startsWith('.git '));
          expect(pointer).toHaveLength(1);
          expect(outsideOf(result.ours.dir)).toEqual(
            gitLeft.filter((entry) => !pointer.includes(entry)),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});
