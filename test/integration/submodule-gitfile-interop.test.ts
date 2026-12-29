/**
 * Cross-tool interop — a submodule read through its `.git`, under names and paths that hold
 * control characters.
 *
 * @proves
 *   surface:        rm, fsck, submodule init
 *   bucket:         cross-tool-interop
 *   unique:         removing and registering submodules leaves git's directories, index, config and module repositories
 *   interopSurface: submodule
 */
import { readFileSync, rmSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fsck } from '../../src/application/commands/fsck.js';
import { type RmOptions, rm } from '../../src/application/commands/rm.js';
import {
  type SubmoduleInitResult,
  submoduleInit,
} from '../../src/application/commands/submodule.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { write } from './rebase-patch-fixtures.js';
import {
  type Attempt,
  embedded,
  FIRST,
  NAMES,
  outsideState,
  PEER_URL,
  registered,
  removeSites,
  row,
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

afterAll(removeSites);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule .git interop', () => {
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

const init =
  (paths?: ReadonlyArray<string>) =>
  (ctx: Context): Promise<SubmoduleInitResult> =>
    submoduleInit(ctx, paths === undefined ? {} : { paths });

/** Listed out of index order, so the order of the walk shows. */
const THREE: ReadonlyArray<Sub> = [own('b'), own('a'), { ...own('c'), pin: SECOND }];

const three =
  (change: (dir: string) => void = () => {}) =>
  (dir: string): void => {
    registered(dir, THREE);
    change(dir);
  };

const gitmodulesOf = (subs: ReadonlyArray<Sub>): string =>
  subs.map((sub) => row(sub.name, sub.path)).join('');

const rewriteGitmodules =
  (text: (current: string) => string) =>
  (dir: string): void =>
    write(dir, '.gitmodules', text(readFileSync(path.join(dir, '.gitmodules'), 'utf8')));

/** The stage-0 entry at `entry` replaced by stages 1, 2 and 3 of the same object. */
const unmerge =
  (entry: string) =>
  (dir: string): void => {
    const [mode, id] = theirs(dir, 'ls-files', '-s', '--', entry).split(/\s+/);
    theirs(dir, 'update-index', '--force-remove', entry);
    const stages = [1, 2, 3].map((stage) => `${mode} ${id} ${stage}\t${entry}\n`).join('');
    runGit(['-C', dir, 'update-index', '--index-info'], { input: stages });
  };

const withoutGitlinkB = three((dir) => theirs(dir, 'update-index', '--force-remove', 'b'));

const INIT_OK = 0;
const INIT_NO_MATCH = 1;
const INIT_FATAL = 128;

const noMatch = (missing: string) => ({
  error: { code: 'PATHSPEC_NO_MATCH', pattern: missing, patterns: [missing] },
});
const noName = (at: string) => ({ error: { code: 'SUBMODULE_NAME_NOT_FOUND', path: at } });
const noUrl = (name: string) => ({
  error: {
    code: 'INVALID_OPTION',
    option: `submodule.${name}.url`,
    reason: 'no url in .gitmodules',
  },
});

const registeredPaths = (attempted: Attempt | undefined): ReadonlyArray<string> | undefined =>
  attempted !== undefined && 'result' in attempted
    ? (attempted.result as SubmoduleInitResult).entries.map((entry) => entry.path)
    : undefined;

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule init interop', () => {
  describe.each([
    {
      given: 'a row without a gitlink, no path named',
      seed: withoutGitlinkB,
      paths: undefined,
      selected: ['a', 'c'],
    },
    { given: 'a tracked file named alone', seed: three(), paths: ['k'], selected: [] },
    { given: 'a submodule and a tracked file', seed: three(), paths: ['a', 'k'], selected: ['a'] },
    {
      given: 'three submodules named backwards',
      seed: three(),
      paths: ['c', 'b', 'a'],
      selected: ['a', 'b', 'c'],
    },
    {
      given: '.gitmodules removed from the work tree',
      seed: three((dir) => rmSync(path.join(dir, '.gitmodules'))),
      paths: undefined,
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'a second row for one path',
      seed: three(rewriteGitmodules((current) => `${current}${row('b2', 'b')}`)),
      paths: undefined,
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'a url already set and an update mode declared',
      seed: three((dir) => {
        theirs(dir, 'config', 'submodule.a.url', 'custom://keep');
        rewriteGitmodules(() =>
          THREE.map((sub) => row(sub.name, sub.path, '\tupdate = merge\n')).join(''),
        )(dir);
      }),
      paths: undefined,
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'submodule.active naming one submodule',
      seed: three((dir) => theirs(dir, 'config', 'submodule.active', 'a')),
      paths: undefined,
      selected: ['a'],
    },
    {
      given: 'a deactivated submodule with a url',
      seed: three((dir) => {
        theirs(dir, 'config', 'submodule.a.active', 'false');
        theirs(dir, 'config', 'submodule.a.url', 'custom://keep');
      }),
      paths: undefined,
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'an unmerged gitlink',
      seed: three(unmerge('b')),
      paths: undefined,
      selected: ['a', 'b', 'c'],
    },
  ])('Given $given', ({ seed, paths, selected }) => {
    describe('When init runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            seed,
            ['submodule', '-q', 'init', '--', ...(paths ?? [])],
            init(paths),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([INIT_OK]);
          expect(registeredPaths(result.ours.attempts[0])).toEqual(selected);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a named row without a gitlink',
      seed: withoutGitlinkB,
      paths: ['b'],
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('b'),
    },
    {
      given: 'a row without a gitlink named after a good one',
      seed: withoutGitlinkB,
      paths: ['a', 'b'],
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('b'),
    },
    {
      given: 'an unknown path named after a good one',
      seed: withoutGitlinkB,
      paths: ['a', 'nope'],
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('nope'),
    },
    {
      given: 'a gitlink without a row after a good one',
      seed: three(rewriteGitmodules(() => gitmodulesOf([own('a'), own('c')]))),
      paths: undefined,
      exitCode: INIT_FATAL,
      refusal: noName('b'),
    },
    {
      given: 'a row without a url after a good one',
      seed: three(
        rewriteGitmodules(
          () => `${gitmodulesOf([own('a'), own('c')])}[submodule "b"]\n\tpath = b\n`,
        ),
      ),
      paths: undefined,
      exitCode: INIT_FATAL,
      refusal: noUrl('b'),
    },
    {
      given: 'an unmerged .gitmodules',
      seed: three(unmerge('.gitmodules')),
      paths: undefined,
      exitCode: INIT_FATAL,
      refusal: noName('a'),
    },
  ])('Given $given', ({ seed, paths, exitCode, refusal }) => {
    describe('When init runs', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            seed,
            ['submodule', '-q', 'init', '--', ...(paths ?? [])],
            init(paths),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([exitCode]);
          expect(result.ours.attempts).toEqual([refusal]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ...[...SAFE_NAMES, 'Icon\r', 'q/f\r'].map((name) => own(name)),
    ...['a\r', '..\r/x', '..\x7f/..\x01', '\r-u', 'a\x1b]0;t\x07'].map((name) => ({
      name,
      path: 'p',
    })),
  ])('Given the submodule $name at the path $path', (sub) => {
    describe('When init runs', () => {
      it(
        'Then it is registered as git registers it',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            (dir) => registered(dir, [sub]),
            ['submodule', '-q', 'init'],
            init(),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([INIT_OK]);
          expect(registeredPaths(result.ours.attempts[0])).toEqual([sub.path]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
