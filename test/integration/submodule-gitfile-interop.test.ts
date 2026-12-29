/**
 * Cross-tool interop — a submodule read through its `.git`, under names and paths that hold
 * control characters.
 *
 * @proves
 *   surface:        rm, fsck, submodule init, submodule add, submodule update
 *   bucket:         cross-tool-interop
 *   unique:         removing, registering, adding and cloning submodules leaves git's directories, index, config and module repositories
 *   interopSurface: submodule
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fsck } from '../../src/application/commands/fsck.js';
import { type RmOptions, rm } from '../../src/application/commands/rm.js';
import {
  type SubmoduleInitResult,
  type SubmoduleUpdateResult,
  submoduleAdd,
  submoduleInit,
  submoduleUpdate,
} from '../../src/application/commands/submodule.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { write } from './rebase-patch-fixtures.js';
import {
  type Attempt,
  based,
  embedded,
  FIRST,
  type ModuleState,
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

const add =
  (at: string, name?: string) =>
  (ctx: Context): Promise<unknown> =>
    submoduleAdd(ctx, { url: PEER_URL, path: at, ...(name === undefined ? {} : { name }) });

const addArgs = (at: string, name?: string): ReadonlyArray<string> => [
  'submodule',
  '-q',
  'add',
  ...(name === undefined ? [] : ['--name', name]),
  '--',
  PEER_URL,
  at,
];

const ADD_FATAL = 128;
const AT = 'libs/sub';

const plain =
  (change: (dir: string) => void) =>
  (dir: string): void => {
    based(dir);
    change(dir);
  };

const makeDirectory = (dir: string, at: string): void => {
  mkdirSync(path.join(dir, at), { recursive: true });
};

const writeBelow = (dir: string, at: string, content: string): void => {
  makeDirectory(dir, path.dirname(at));
  write(dir, at, content);
};

const linkAt = (dir: string, at: string, target: string): void => {
  makeDirectory(dir, path.dirname(at));
  symlinkSync(target, path.join(dir, at));
};

/** `AT/x` recorded in the index, and nothing on disk. */
const trackedBelow = (dir: string): void => {
  writeBelow(dir, `${AT}/x`, 'x\n');
  theirs(dir, 'add', `${AT}/x`);
  rmSync(path.join(dir, 'libs'), { recursive: true });
};

const namedElsewhere = (name: string): Sub => ({ name, path: 'other' });

const occupied = (code: string) => ({ error: { code, path: AT } });
const usedName = {
  error: {
    code: 'INVALID_OPTION',
    option: 'submodule.add.name',
    reason: "'m' already used for path 'other'",
  },
};
const unwritable = { error: { code: 'FILE_NOT_FOUND', path: '.gitmodules' } };
const nested = { error: { code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b', inside: 'a' } };

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule add target interop', () => {
  describe.each([
    {
      given: 'an empty directory at the path',
      seed: plain((dir) => makeDirectory(dir, AT)),
      refusal: occupied('FILE_EXISTS'),
    },
    {
      given: 'a directory holding a file at the path',
      seed: plain((dir) => writeBelow(dir, `${AT}/a`, 'local\n')),
      refusal: occupied('FILE_EXISTS'),
    },
    {
      given: 'a directory holding ignored files only at the path',
      seed: plain((dir) => {
        write(dir, '.gitignore', '*.log\n');
        writeBelow(dir, `${AT}/x.log`, 'log\n');
      }),
      refusal: occupied('FILE_EXISTS'),
    },
    {
      given: 'a repository without a commit at the path',
      seed: plain((dir) => {
        makeDirectory(dir, AT);
        theirs(path.join(dir, AT), 'init', '-q', '-b', 'main');
      }),
      refusal: occupied('FILE_EXISTS'),
    },
    {
      given: 'a file at the path',
      seed: plain((dir) => writeBelow(dir, AT, 'file\n')),
      refusal: occupied('TARGET_DIRECTORY_NOT_EMPTY'),
    },
    {
      given: 'a live symbolic link at the path',
      seed: plain((dir) => {
        makeDirectory(dir, 'elsewhere');
        linkAt(dir, AT, '../elsewhere');
      }),
      refusal: occupied('SUBMODULE_PATH_IS_SYMLINK'),
    },
    {
      given: 'a dangling symbolic link at the path',
      seed: plain((dir) => linkAt(dir, AT, '../nowhere')),
      refusal: occupied('SUBMODULE_PATH_IS_SYMLINK'),
    },
    {
      given: 'a symbolic link above the path',
      seed: plain((dir) => {
        makeDirectory(dir, 'real');
        linkAt(dir, 'libs', 'real');
      }),
      refusal: { error: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: AT, component: 'libs' } },
    },
    {
      given: 'an entry tracked below the path, deleted',
      seed: plain(trackedBelow),
      refusal: occupied('SUBMODULE_PATH_EXISTS'),
    },
    {
      given: 'an entry tracked below the path, there',
      seed: plain((dir) => {
        writeBelow(dir, `${AT}/x`, 'x\n');
        theirs(dir, 'add', `${AT}/x`);
      }),
      refusal: occupied('SUBMODULE_PATH_EXISTS'),
    },
    {
      given: 'the path tracked as a file',
      seed: plain((dir) => {
        writeBelow(dir, AT, 'file\n');
        theirs(dir, 'add', AT);
      }),
      refusal: occupied('SUBMODULE_PATH_EXISTS'),
    },
  ])('Given $given', ({ seed, refusal }) => {
    describe('When add names it', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, addArgs(AT), add(AT));

          // Assert
          expect(result.git.exitCodes).toEqual([ADD_FATAL]);
          expect(result.ours.attempts).toEqual([refusal]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'the name on another path, its module not there',
      seed: (dir: string) => registered(dir, [namedElsewhere('m')]),
      name: 'm',
      refusal: usedName,
    },
    {
      given: 'the name on another path, its module there',
      seed: (dir: string) => updated(dir, [namedElsewhere('m')]),
      name: 'm',
      refusal: usedName,
    },
    {
      given: 'a first section of the name without a path',
      seed: plain((dir) => {
        write(dir, '.gitmodules', `[submodule "m"]\n\turl = ${PEER_URL}\n${row('m', 'other')}`);
        theirs(dir, 'add', '.gitmodules');
      }),
      name: 'm',
      refusal: usedName,
    },
    {
      given: '.gitmodules recorded and missing from the work tree',
      seed: (dir: string) => {
        registered(dir, [namedElsewhere('m')]);
        rmSync(path.join(dir, '.gitmodules'));
      },
      name: 'fresh',
      refusal: unwritable,
    },
    {
      given: 'a module a beside the name a/b',
      seed: (dir: string) => updated(dir, [{ name: 'a', path: 'p' }]),
      name: 'a/b',
      refusal: nested,
    },
  ])('Given $given', ({ seed, name, refusal }) => {
    describe('When add takes the name', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, addArgs(AT, name), add(AT, name));

          // Assert
          expect(result.git.exitCodes).toEqual([ADD_FATAL]);
          expect(result.ours.attempts).toEqual([refusal]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const UPDATE_REFUSED = 1;
const updateArgs = ['submodule', '-q', 'update', '--init'];
const update = (ctx: Context): Promise<unknown> => submoduleUpdate(ctx, { init: true });

const neverCloned =
  (change: (dir: string) => void) =>
  (dir: string): void => {
    registered(dir, [{ name: 'm', path: 'p' }]);
    rmSync(path.join(dir, 'p'), { recursive: true, force: true });
    change(dir);
  };

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update target interop', () => {
  describe.each([
    {
      given: 'a directory holding a file',
      seed: neverCloned((dir) => writeBelow(dir, 'p/local', 'local\n')),
    },
    {
      given: 'a directory holding a file the submodule also has',
      seed: neverCloned((dir) => writeBelow(dir, 'p/a', 'local\n')),
    },
    {
      given: 'a directory holding an empty directory',
      seed: neverCloned((dir) => makeDirectory(dir, 'p/empty')),
    },
    {
      given: 'a directory holding ignored files only',
      seed: neverCloned((dir) => {
        write(dir, '.gitignore', '*.log\n');
        writeBelow(dir, 'p/x.log', 'log\n');
      }),
    },
    {
      given: 'an ignored directory holding a file',
      seed: neverCloned((dir) => {
        write(dir, '.gitignore', 'p\n');
        writeBelow(dir, 'p/local', 'local\n');
      }),
    },
    { given: 'a file', seed: neverCloned((dir) => write(dir, 'p', 'file\n')) },
  ])('Given $given at the path of a submodule never cloned', ({ seed }) => {
    describe('When update runs with init', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateArgs, update);

          // Assert
          expect(result.git.exitCodes).toEqual([UPDATE_REFUSED]);
          expect(result.ours.attempts).toEqual([
            { error: { code: 'TARGET_DIRECTORY_NOT_EMPTY', path: 'p' } },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { given: 'a missing directory', seed: neverCloned(() => {}) },
    { given: 'an empty directory', seed: neverCloned((dir) => makeDirectory(dir, 'p')) },
  ])('Given $given at the path of a submodule never cloned', ({ seed }) => {
    describe('When update runs with init', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateArgs, update);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: expect.anything() }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

/** `add` as git spells it, `options` before the url. */
const addWith = (
  at: string,
  name: string,
  options: { readonly branch?: string } = {},
): ReadonlyArray<string> => [
  'submodule',
  '-q',
  'add',
  ...(options.branch === undefined ? [] : ['-b', options.branch]),
  '--name',
  name,
  '--',
  PEER_URL,
  at,
];

const addOnBranch =
  (at: string, name: string, options: { readonly branch?: string }) =>
  (ctx: Context): Promise<unknown> =>
    submoduleAdd(ctx, { url: PEER_URL, path: at, name, ...options });

const notARepositoryAt = (at: string) => ({
  error: { code: 'GITFILE_NOT_A_REPOSITORY', path: `${at}/.git` },
});

const lineFeedSection = {
  error: {
    code: 'INVALID_OPTION',
    option: 'config',
    reason: 'subsection must not contain a newline or NUL',
  },
};

const added = (name: string, at: string) => ({
  result: expect.objectContaining({ name, path: at }),
});

/**
 * git logs the reset of a branch that is there already, which a `HEAD` on that branch records
 * too; tsgit logs no line in `HEAD` for it.
 */
const withoutBranchReset = (state: ModuleState): ModuleState => ({
  ...state,
  repositories: state.repositories.map((repository) => ({
    ...repository,
    reflog: repository.reflog.filter((line) => !line.includes(' branch: Reset to origin/')),
  })),
});

/** git's `add` of the submodule `a` at `a`, then `change`. */
const withShorterName = (change: (dir: string) => void) =>
  plain((dir) => {
    theirs(dir, 'submodule', '-q', 'add', '--', PEER_URL, 'a');
    change(dir);
  });

const recording = (worktree: string) =>
  withShorterName((dir) => {
    makeDirectory(dir, 'elsewhere');
    theirs(dir, 'config', '-f', '.git/modules/a/config', 'core.worktree', worktree);
  });

const recordingNoValue = withShorterName((dir) => {
  const config = path.join(dir, '.git/modules/a/config');
  const text = readFileSync(config, 'utf8').replace(/worktree = .*/, 'worktree');
  write(dir, '.git/modules/a/config', text);
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule add through the .git file interop', () => {
  describe.each([
    { name: 'Icon\r', at: 'Icon\r' },
    { name: 'q/f\r', at: 'q/f\r' },
    { name: 'a\r', at: 'a\r' },
    { name: 'Icon\r', at: 'p' },
    { name: 'q/f\r', at: 'p' },
    { name: 'a\r', at: 'p' },
    { name: 'n\n', at: 'p' },
  ])('Given the name $name at the path $at, ending in a line end', ({ name, at }) => {
    describe('When add runs twice', () => {
      it(
        'Then both tools refuse both times and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            plain(() => {}),
            addArgs(at, name),
            add(at, name),
            {
              times: 2,
            },
          );

          // Assert
          expect(result.git.exitCodes).toEqual([ADD_FATAL, ADD_FATAL]);
          expect(result.ours.attempts).toEqual([
            notARepositoryAt(at),
            { error: { code: 'FILE_EXISTS', path: at } },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['p', 'n\nl'])('Given a name holding a line feed at the path %j', (at) => {
    describe('When add runs', () => {
      it(
        'Then both tools stage the gitlink and stop at the section header',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            plain(() => {}),
            addArgs(at, 'n\nl'),
            add(at, 'n\nl'),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([ADD_FATAL]);
          expect(result.ours.attempts).toEqual([lineFeedSection]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { given: 'its HEAD on a branch', seed: withShorterName(() => {}) },
    {
      given: 'a file of it edited',
      seed: withShorterName((dir) => write(dir, 'a/a', 'edited\n')),
    },
    {
      given: 'its HEAD detached',
      seed: withShorterName((dir) => theirs(path.join(dir, 'a'), 'checkout', '-q', '--detach')),
    },
    { given: 'it recording another directory', seed: recording('../../../elsewhere') },
  ])('Given a submodule a, $given', ({ seed }) => {
    describe.each([
      { options: {}, spelled: 'no branch' },
      { options: { branch: 'main' }, spelled: 'a branch' },
    ])('When add takes a and a CR at another path with $spelled', ({ options }) => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            seed,
            addWith('p', 'a\r', options),
            addOnBranch('p', 'a\r', options),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([added('a\r', 'p')]);
          expect(result.ours.state).toEqual(withoutBranchReset(result.git.state));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a missing directory',
      seed: recording('../../../missing'),
      code: 'FILE_NOT_FOUND',
    },
    { given: 'an empty value', seed: recording(''), code: 'FILE_NOT_FOUND' },
    { given: 'a file', seed: recording('../../../k'), code: 'NOT_A_DIRECTORY' },
    { given: 'a key without a value', seed: recordingNoValue, code: 'CONFIG_MISSING_VALUE' },
  ])('Given a submodule a recording $given as its work tree', ({ seed, code }) => {
    describe('When add takes a and a CR at another path', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, addArgs('p', 'a\r'), add('p', 'a\r'));

          // Assert
          expect(result.git.exitCodes).toEqual([ADD_FATAL]);
          expect(result.ours.attempts).toEqual([{ error: expect.objectContaining({ code }) }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ...SAFE_NAMES.map((name) => own(name)),
    ...['Icon\r', 'n\nl'].map((at) => ({ name: 'plain', path: at })),
    ...['..\r/x', '..\x7f/..\x01', '\r-u', 'a\x1b]0;t\x07'].map((name) => ({ name, path: 'p' })),
    ...['q/f\r', 'a\r', 'x\n[core]\n\tfsmonitor=y'].map((at) => ({ name: 'plain', path: at })),
  ])('Given the submodule $name to add at the path $path', ({ name, path: at }) => {
    describe('When add runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            plain(() => {}),
            addArgs(at, name),
            add(at, name),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([added(name, at)]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { above: 'libs', at: AT },
    { above: 'libs/x', at: 'libs/x/sub' },
  ])('Given a regular file at $above, above the path', ({ above, at }) => {
    describe('When add names it', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            plain((dir) => writeBelow(dir, above, 'file\n')),
            addArgs(at),
            add(at),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([ADD_FATAL]);
          expect(result.ours.attempts).toEqual([{ error: { code: 'NOT_A_DIRECTORY', path: at } }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const updateWith =
  (options: { readonly init?: true; readonly paths?: ReadonlyArray<string> }) =>
  (ctx: Context): Promise<SubmoduleUpdateResult> =>
    submoduleUpdate(ctx, options);

const updateArgsWith = ({
  init: withInit,
  paths = [],
}: {
  readonly init?: true;
  readonly paths?: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
  'submodule',
  '-q',
  'update',
  ...(withInit === undefined ? [] : ['--init']),
  '--',
  ...paths,
];

const updatedPaths = (attempted: Attempt | undefined): ReadonlyArray<string> | undefined =>
  attempted !== undefined && 'result' in attempted
    ? (attempted.result as SubmoduleUpdateResult).entries.map((entry) => entry.path)
    : undefined;

/** `three` with git's `init` run first, then `change`. */
const initialised = (change: (dir: string) => void = () => {}): ((dir: string) => void) =>
  three((dir) => {
    theirs(dir, 'submodule', '-q', 'init');
    change(dir);
  });

const withoutRowB = rewriteGitmodules(() => gitmodulesOf([own('a'), own('c')]));
const rowB2 = rewriteGitmodules((current) => `${current}${row('b2', 'b')}`);
const removeGitmodules = (dir: string): void => rmSync(path.join(dir, '.gitmodules'));
const dropGitlinkB = (dir: string): void => {
  theirs(dir, 'update-index', '--force-remove', 'b');
};

/** `b` unmerged between a gitlink and a file. */
const unmergeWithFile =
  (gitlinkStage: number, fileStage: number) =>
  (dir: string): void => {
    const [, commit] = theirs(dir, 'ls-files', '-s', '--', 'b').split(/\s+/);
    const [, blob] = theirs(dir, 'ls-files', '-s', '--', 'k').split(/\s+/);
    theirs(dir, 'update-index', '--force-remove', 'b');
    const stages = `160000 ${commit} ${gitlinkStage}\tb\n100644 ${blob} ${fileStage}\tb\n`;
    runGit(['-C', dir, 'update-index', '--index-info'], { input: stages });
  };

/** `a`, registered, with `lines` in its own config section and no url there. */
const withoutUrl =
  (...settings: ReadonlyArray<readonly [string, string]>) =>
  (dir: string): void => {
    registered(dir, [own('a')]);
    for (const [key, value] of settings) theirs(dir, 'config', key, value);
  };

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update selection interop', () => {
  describe.each([
    { given: 'rows out of index order', seed: three(), init: true, selected: ['a', 'b', 'c'] },
    {
      given: 'a row without a gitlink',
      seed: withoutGitlinkB,
      init: true,
      selected: ['a', 'c'],
    },
    {
      given: 'a row without a gitlink, once initialised',
      seed: initialised(dropGitlinkB),
      selected: ['a', 'c'],
    },
    { given: 'a tracked file named alone', seed: three(), init: true, paths: ['k'], selected: [] },
    {
      given: 'a submodule and a tracked file',
      seed: three(),
      init: true,
      paths: ['a', 'k'],
      selected: ['a'],
    },
    {
      given: 'a submodule and a tracked file, once initialised',
      seed: initialised(),
      paths: ['a', 'k'],
      selected: ['a'],
    },
    {
      given: 'three submodules named backwards',
      seed: three(),
      init: true,
      paths: ['c', 'b', 'a'],
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'three initialised submodules named backwards',
      seed: initialised(),
      paths: ['c', 'b', 'a'],
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'a gitlink without a row, once initialised',
      seed: initialised(withoutRowB),
      selected: ['a', 'c'],
    },
    { given: 'an unmerged gitlink', seed: initialised(unmerge('b')), selected: ['a', 'c'] },
    {
      given: 'an unmerged gitlink never initialised',
      seed: three(unmerge('b')),
      init: true,
      selected: ['a', 'c'],
    },
    {
      given: 'a path unmerged between a gitlink at stage 2 and a file',
      seed: three(unmergeWithFile(2, 3)),
      init: true,
      selected: ['a', 'c'],
    },
    {
      given: 'a path unmerged between a file and a gitlink at stage 3',
      seed: initialised(unmergeWithFile(3, 2)),
      selected: ['a', 'c'],
    },
    {
      given: 'a deactivated submodule with a url',
      seed: initialised((dir) => theirs(dir, 'config', 'submodule.a.active', 'false')),
      selected: ['b', 'c'],
    },
    {
      given: 'an active submodule without a url',
      seed: withoutUrl(['submodule.a.active', 'true']),
      selected: ['a'],
    },
    {
      given: 'submodule.active matching a submodule without a url',
      seed: withoutUrl(['submodule.active', 'a']),
      selected: ['a'],
    },
    {
      given: '.gitmodules removed from the work tree',
      seed: three(removeGitmodules),
      init: true,
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'a second row for one path',
      seed: three(rowB2),
      init: true,
      selected: ['a', 'b', 'c'],
    },
    {
      given: 'an unmerged .gitmodules, once initialised',
      seed: initialised(unmerge('.gitmodules')),
      selected: [],
    },
    {
      given: 'a deinitialised submodule',
      seed: (dir: string) => {
        updated(dir, [own('a')]);
        theirs(dir, 'submodule', '-q', 'deinit', 'a');
      },
      selected: [],
    },
  ])('Given $given', ({ seed, init: withInit, paths, selected }) => {
    describe('When update runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const options = { ...(withInit ? { init: true as const } : {}), ...(paths && { paths }) };
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateArgsWith(options), updateWith(options));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(updatedPaths(result.ours.attempts[0])).toEqual(selected);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(SAFE_NAMES.map(own))('Given the submodule $name never cloned', (sub) => {
    describe('When update runs with init', () => {
      it(
        'Then it is checked out as git checks it out',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut((dir) => registered(dir, [sub]), updateArgs, update);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(updatedPaths(result.ours.attempts[0])).toEqual([sub.path]);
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
      options: { init: true as const, paths: ['b'] },
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('b'),
    },
    {
      given: 'a named row without a gitlink, once initialised',
      seed: initialised(dropGitlinkB),
      options: { paths: ['b'] },
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('b'),
    },
    {
      given: 'a row without a gitlink named after a good one',
      seed: withoutGitlinkB,
      options: { init: true as const, paths: ['a', 'b'] },
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('b'),
    },
    {
      given: 'an unknown path named after a good one',
      seed: initialised(),
      options: { paths: ['a', 'nope'] },
      exitCode: INIT_NO_MATCH,
      refusal: noMatch('nope'),
    },
    {
      given: 'a gitlink without a row after a good one',
      seed: three(withoutRowB),
      options: { init: true as const },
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
      options: { init: true as const },
      exitCode: INIT_FATAL,
      refusal: noUrl('b'),
    },
    {
      given: 'an unmerged .gitmodules',
      seed: three(unmerge('.gitmodules')),
      options: { init: true as const },
      exitCode: INIT_FATAL,
      refusal: noName('a'),
    },
  ])('Given $given', ({ seed, options, exitCode, refusal }) => {
    describe('When update runs', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateArgsWith(options), updateWith(options));

          // Assert
          expect(result.git.exitCodes).toEqual([exitCode]);
          expect(result.ours.attempts).toEqual([refusal]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(
    [
      { given: 'a url without a value', key: 'url', lines: '\turl\n' },
      { given: 'a url whose last line has no value', key: 'url', lines: '\turl = x\n\turl\n' },
      { given: 'an update without a value', key: 'update', lines: '\tupdate\n' },
      {
        given: 'an update whose last line has no value',
        key: 'update',
        lines: '\tupdate = merge\n\tupdate\n',
      },
    ].flatMap((row) => [
      { ...row, command: 'init', call: init(), args: ['submodule', '-q', 'init'] },
      { ...row, command: 'update --init', call: update, args: updateArgs },
    ]),
  )('Given $given, for $command', ({ call, args, key, lines }) => {
    describe('When it runs', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            (dir) => {
              registered(dir, [own('a')]);
              appendFileSync(path.join(dir, '.git/config'), `[submodule "a"]\n${lines}`);
            },
            args,
            call,
          );

          // Assert
          expect(result.git.exitCodes).toEqual([INIT_FATAL]);
          expect(result.ours.attempts).toEqual([
            {
              error: expect.objectContaining({
                code: 'CONFIG_MISSING_VALUE',
                key: `submodule.a.${key}`,
              }),
            },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a symbolic link to an empty directory at the path',
      at: 'p',
      change: (dir: string) => {
        makeDirectory(dir, 'elsewhere');
        linkAt(dir, 'p', 'elsewhere');
      },
      refusal: { error: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'p' } },
    },
    {
      given: 'a dangling symbolic link at the path',
      at: 'p',
      change: (dir: string) => linkAt(dir, 'p', 'nowhere'),
      refusal: { error: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'p' } },
    },
    {
      given: 'a symbolic link above the path',
      at: 'libs/p',
      change: (dir: string) => {
        makeDirectory(dir, 'real');
        linkAt(dir, 'libs', 'real');
      },
      refusal: { error: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'libs/p', component: 'libs' } },
    },
  ])('Given $given', ({ at, change, refusal }) => {
    describe('When update runs with init', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(
            (dir) => {
              registered(dir, [{ name: 'm', path: at }]);
              rmSync(path.join(dir, at.split('/')[0] as string), { recursive: true, force: true });
              change(dir);
            },
            updateArgs,
            update,
          );

          // Assert
          expect(result.git.exitCodes).toEqual([UPDATE_REFUSED]);
          expect(result.ours.attempts).toEqual([refusal]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
