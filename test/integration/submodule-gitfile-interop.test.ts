/**
 * Cross-tool interop — a submodule read through its `.git`, under names and paths that hold
 * control characters.
 *
 * @proves
 *   surface:        rm, fsck, submodule init, submodule add, submodule update, submodule sync, submodule list
 *   bucket:         cross-tool-interop
 *   unique:         removing, registering, adding, cloning, syncing and listing submodules leaves git's directories, index, config and module repositories
 *   interopSurface: submodule
 */
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { add as addPaths } from '../../src/application/commands/add.js';
import { fsck } from '../../src/application/commands/fsck.js';
import { mv } from '../../src/application/commands/mv.js';
import { type RmOptions, rm } from '../../src/application/commands/rm.js';
import { status } from '../../src/application/commands/status.js';
import {
  type SubmoduleDeinitOptions,
  type SubmoduleInitResult,
  type SubmoduleListResult,
  type SubmoduleSyncOptions,
  type SubmoduleSyncResult,
  type SubmoduleUpdateOptions,
  type SubmoduleUpdateResult,
  submoduleAdd,
  submoduleDeinit,
  submoduleInit,
  submoduleList,
  submoduleSync,
  submoduleUpdate,
} from '../../src/application/commands/submodule.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { write } from './rebase-patch-fixtures.js';
import {
  type Attempt,
  based,
  CLIMBING_POINTERS,
  type ClimbingPointer,
  callUnder,
  embedded,
  FIRST,
  gitUnder,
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
  type Sealed,
  type Sub,
  spawnGit,
  theirs,
  throughClimbingPointer,
  updated,
  upstream,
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

const outsideStateBeside = (dir: string): ReadonlyArray<string> =>
  outsideState(path.join(path.dirname(dir), 'outside'));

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
          expect(outsideStateBeside(result.ours.dir)).toEqual(outsideStateBeside(result.git.dir));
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
          const gitLeft = outsideStateBeside(result.git.dir);
          const pointer = gitLeft.filter((entry) => entry.startsWith('.git '));
          expect(pointer).toHaveLength(1);
          expect(outsideStateBeside(result.ours.dir)).toEqual(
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

const updateRunning =
  (options: SubmoduleUpdateOptions = {}) =>
  (ctx: Context): Promise<SubmoduleUpdateResult> =>
    submoduleUpdate(ctx, options);

const updateLine = ({ init: withInit, mode }: SubmoduleUpdateOptions): ReadonlyArray<string> => [
  'submodule',
  '-q',
  'update',
  ...(withInit === true ? ['--init'] : []),
  ...(mode === undefined ? [] : [`--${mode}`]),
];

const inDir =
  (...steps: ReadonlyArray<(dir: string) => void>) =>
  (dir: string): void => {
    for (const step of steps) step(dir);
  };

const checkedOutAt =
  (...subs: ReadonlyArray<Sub>) =>
  (dir: string): void =>
    updated(dir, subs);

const P: Sub = own('p');

const deinit = (dir: string): void => {
  theirs(dir, 'submodule', '-q', 'deinit', '--all');
};

const drop =
  (at: string) =>
  (dir: string): void =>
    rmSync(path.join(dir, at), { recursive: true, force: true });

const put =
  (at: string, content: string) =>
  (dir: string): void =>
    writeBelow(dir, at, content);

const setConfig =
  (at: string, ...args: ReadonlyArray<string>) =>
  (dir: string): void => {
    theirs(path.join(dir, at), 'config', ...args);
  };

/** A commit of its own on a branch of the module checked out at `at`. */
const ownBranch =
  (at: string) =>
  (dir: string): void => {
    const module = path.join(dir, at);
    theirs(module, 'config', 'user.name', 'A');
    theirs(module, 'config', 'user.email', 'a@x');
    theirs(module, 'checkout', '-q', '-b', 'own');
    write(module, 'c', 'c\n');
    theirs(module, 'add', 'c');
    theirs(module, 'commit', '-q', '-m', 'own');
  };

const movePin =
  (...paths: ReadonlyArray<string>) =>
  (dir: string): void => {
    for (const at of paths) {
      theirs(dir, 'update-index', '--cacheinfo', `160000,${SECOND},${at}`);
    }
  };

const neverClonedWith =
  (extra: string) =>
  (dir: string): void =>
    registered(dir, [{ ...P, extra }]);

const repositoryAtPath = (dir: string): void => {
  registered(dir, [P]);
  drop('p')(dir);
  theirs(dir, 'clone', '-q', PEER_URL, 'p');
};

interface UpdateRow {
  readonly given: string;
  readonly seed: (dir: string) => void;
  readonly options?: SubmoduleUpdateOptions;
}

const DEEP_P: Sub = own('x/y/p');
const BELOW_P: Sub = { name: 'p', path: 'l/p' };

const CHECKED_OUT_ROWS: ReadonlyArray<UpdateRow> = [
  {
    given: 'a deinitialised submodule',
    seed: inDir(checkedOutAt(P), deinit),
    options: { init: true },
  },
  {
    given: 'a deinitialised submodule three directories deep',
    seed: inDir(checkedOutAt(DEEP_P), deinit),
    options: { init: true },
  },
  { given: 'the directory removed', seed: inDir(checkedOutAt(P), drop('p')) },
  { given: 'the parent directory removed', seed: inDir(checkedOutAt(BELOW_P), drop('l')) },
  { given: '.git alone removed', seed: inDir(checkedOutAt(P), drop('p/.git')) },
  {
    given: 'a deinitialised submodule with a file edited and one untracked',
    seed: inDir(checkedOutAt(P), deinit, put('p/a', 'mine\n'), put('p/z', 'z\n')),
    options: { init: true },
  },
  {
    given: '.git removed with a file edited and one untracked',
    seed: inDir(checkedOutAt(P), drop('p/.git'), put('p/a', 'mine\n'), put('p/z', 'z\n')),
  },
  ...(['merge', 'rebase'] as const).flatMap((mode) => [
    {
      given: `.git removed over a module on its own branch, with --${mode}`,
      seed: inDir(checkedOutAt(P), ownBranch('p'), drop('p/.git')),
      options: { mode },
    },
    {
      given: `a submodule never cloned with update = ${mode}`,
      seed: neverClonedWith(`\tupdate = ${mode}\n`),
      options: { init: true as const },
    },
    {
      given: `a submodule never cloned, with --${mode}`,
      seed: neverClonedWith(''),
      options: { init: true as const, mode },
    },
    {
      given: `.git in place over a module on its own branch, with --${mode}`,
      seed: inDir(checkedOutAt(P), ownBranch('p'), movePin('p')),
      options: { mode },
    },
  ]),
  {
    given: 'update = none and a submodule never cloned',
    seed: neverClonedWith('\tupdate = none\n'),
    options: { init: true },
  },
  {
    given: 'update = none after deinit',
    seed: inDir(checkedOutAt({ ...P, extra: '\tupdate = none\n' }), deinit),
    options: { init: true },
  },
  {
    given: 'update = none without .git',
    seed: inDir(checkedOutAt(P), drop('p/.git'), setConfig('.', 'submodule.p.update', 'none')),
  },
  {
    given: 'update = none and a submodule never cloned, with --checkout',
    seed: neverClonedWith('\tupdate = none\n'),
    options: { init: true, mode: 'checkout' },
  },
  {
    given: 'update = none without .git, with --checkout',
    seed: inDir(checkedOutAt(P), drop('p/.git'), setConfig('.', 'submodule.p.update', 'none')),
    options: { mode: 'checkout' },
  },
  {
    given: 'core.worktree unset at the pin',
    seed: inDir(checkedOutAt(P), setConfig('.git/modules/p', '--unset', 'core.worktree')),
  },
  { given: 'a file deleted at the pin', seed: inDir(checkedOutAt(P), drop('p/a')) },
  {
    given: 'a repository with a commit at the path of a submodule never cloned',
    seed: repositoryAtPath,
    options: { init: true },
  },
  ...['Icon\r', 'n\nl'].map((at) => ({
    given: `a submodule of a plain name at ${JSON.stringify(at)}`,
    seed: (dir: string) => registered(dir, [{ name: 'm', path: at }]),
    options: { init: true as const },
  })),
  ...['Icon\r', 'q/f\r', 'a\r'].map((name) => ({
    given: `update = none for ${JSON.stringify(name)}`,
    seed: (dir: string) => registered(dir, [{ name, path: name, extra: '\tupdate = none\n' }]),
    options: { init: true as const },
  })),
  { given: 'the name "Icon\\r" without init', seed: (dir) => registered(dir, [own('Icon\r')]) },
];

const succeeded = (attempted: Attempt | undefined): boolean =>
  attempted !== undefined && 'result' in attempted;

const refusalIn = (attempted: Attempt | undefined): object | undefined =>
  attempted !== undefined && 'error' in attempted ? attempted.error : undefined;

const refusedWith = (code: string, more: object = {}) => ({
  error: expect.objectContaining({ code, ...more }),
});

interface RefusedRow extends UpdateRow {
  readonly exitCode: number;
  readonly refusal: object;
}

const THREE_AT_FIRST: ReadonlyArray<Sub> = [own('a'), own('b'), own('c')];

/** `THREE_AT_FIRST` initialised and never cloned, then `change`. */
const trio =
  (change: (dir: string) => void) =>
  (dir: string): void => {
    registered(dir, THREE_AT_FIRST);
    theirs(dir, 'submodule', '-q', 'init');
    change(dir);
  };

const spoiled = (change: (dir: string) => void) => inDir(checkedOutAt(P), movePin('p'), change);

const emptyDotGit = (dir: string): void => {
  drop('p/.git')(dir);
  makeDirectory(dir, 'p/.git');
};

const REFUSED_ROWS: ReadonlyArray<RefusedRow> = [
  {
    given: 'a .git that names a missing directory',
    seed: spoiled(put('p/.git', 'gitdir: ../nowhere\n')),
    exitCode: INIT_FATAL,
    refusal: refusedWith('GITFILE_NOT_A_REPOSITORY', { path: 'p/.git' }),
  },
  {
    given: 'a .git that is garbage',
    seed: spoiled(put('p/.git', 'garbage\n')),
    exitCode: INIT_FATAL,
    refusal: refusedWith('NOT_A_REPOSITORY'),
  },
  {
    given: 'an empty directory for .git',
    seed: spoiled(emptyDotGit),
    exitCode: INIT_FATAL,
    refusal: refusedWith('NOT_A_REPOSITORY'),
  },
  {
    given: 'a module on a branch without a commit',
    seed: spoiled((dir) => theirs(path.join(dir, 'p'), 'checkout', '-q', '--orphan', 'x')),
    exitCode: INIT_FATAL,
    refusal: refusedWith('REF_NOT_FOUND'),
  },
  {
    given: 'a repository without a commit at the path of a submodule never cloned',
    seed: (dir: string) => {
      neverClonedWith('')(dir);
      makeDirectory(dir, 'p');
      theirs(path.join(dir, 'p'), 'init', '-q');
    },
    options: { init: true },
    exitCode: INIT_FATAL,
    refusal: refusedWith('OBJECT_NOT_FOUND', { id: FIRST }),
  },
  {
    given: 'the first of three with local changes',
    seed: inDir(checkedOutAt(...THREE_AT_FIRST), movePin('a', 'b', 'c'), put('a/a', 'mine\n')),
    exitCode: UPDATE_REFUSED,
    refusal: refusedWith('CHECKOUT_OVERWRITE_DIRTY'),
  },
  {
    given: 'the second of three with a url that answers nothing',
    seed: trio((dir) => theirs(dir, 'config', 'submodule.b.url', 'http://127.0.0.1:1/nothing.git')),
    exitCode: UPDATE_REFUSED,
    refusal: refusedWith('MISSING_SERVICE_HEADER', { expected: 'git-upload-pack', actual: '' }),
  },
  {
    given: 'the first of three with an occupied path',
    seed: trio(put('a/local', 'local\n')),
    exitCode: UPDATE_REFUSED,
    refusal: refusedWith('TARGET_DIRECTORY_NOT_EMPTY', { path: 'a' }),
  },
  {
    given: 'the second of three behind a link',
    seed: trio((dir) => {
      drop('b')(dir);
      linkAt(dir, 'b', 'nowhere');
    }),
    exitCode: UPDATE_REFUSED,
    refusal: refusedWith('SUBMODULE_PATH_IS_SYMLINK', { path: 'b' }),
  },
  ...['Icon\r', 'q/f\r', 'a\r'].map((name) => ({
    given: `the committed name ${JSON.stringify(name)}`,
    seed: (dir: string) => registered(dir, [own(name)]),
    options: { init: true as const },
    exitCode: INIT_FATAL,
    refusal: notARepositoryAt(name),
  })),
  {
    given: 'a module that is there and a file at the path',
    seed: inDir(checkedOutAt(P, own('z')), drop('p'), drop('z'), put('p', 'x\n')),
    exitCode: UPDATE_REFUSED,
    refusal: refusedWith('FILE_EXISTS'),
  },
  {
    given: 'a module that is there and a file above the path',
    seed: inDir(checkedOutAt(BELOW_P, own('z')), drop('l'), drop('z'), put('l', 'x\n')),
    exitCode: UPDATE_REFUSED,
    refusal: refusedWith('NOT_A_DIRECTORY'),
  },
];

const moduleIndexes = (dir: string, names: ReadonlyArray<string>): ReadonlyArray<boolean> =>
  names.map(
    (name) =>
      lstatSync(path.join(dir, '.git/modules', name, 'index'), { throwIfNoEntry: false }) !==
      undefined,
  );

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update two passes interop', () => {
  describe.each(CHECKED_OUT_ROWS)('Given $given', ({ seed, options = {} }) => {
    describe('When update runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateLine(options), updateRunning(options));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(succeeded(result.ours.attempts[0])).toBe(true);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(REFUSED_ROWS)('Given $given', ({ seed, options = {}, exitCode, refusal }) => {
    describe('When update runs', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateLine(options), updateRunning(options));

          // Assert
          expect(result.git.exitCodes).toEqual([exitCode]);
          expect(result.ours.attempts).toEqual([refusal]);
          expect(result.ours.state).toEqual(result.git.state);
          const modules = result.git.state.modules.filter((name) => !name.endsWith(' (empty)'));
          expect(moduleIndexes(result.ours.dir, modules)).toEqual(
            moduleIndexes(result.git.dir, modules),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['Icon\r', 'q/f\r', 'a\r'])('Given the committed name %j', (name) => {
    describe('When update --init runs twice', () => {
      it(
        'Then both tools refuse both times and leave the same state',
        async () => {
          // Arrange
          const options = { init: true } as const;
          const sut = runBoth;

          // Act
          const result = await sut(
            (dir) => registered(dir, [own(name)]),
            updateLine(options),
            updateRunning(options),
            { times: 2 },
          );

          // Assert
          expect(result.git.exitCodes).toEqual([INIT_FATAL, INIT_FATAL]);
          expect(result.ours.attempts).toEqual([notARepositoryAt(name), notARepositoryAt(name)]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { given: 'a before a and a CR in .gitmodules', names: ['a', 'a\r'] },
    { given: 'a and a CR before a in .gitmodules', names: ['a\r', 'a'] },
  ])('Given $given', ({ names }) => {
    const subs = names.map(
      (name): Sub => (name === 'a' ? { name, path: 'a' } : { name, path: 'p', pin: SECOND }),
    );
    const seed = (dir: string): void => {
      registered(dir, subs);
      theirs(dir, 'submodule', '-q', 'init');
    };

    describe.each([
      { when: 'update runs', times: 1, exitCodes: [0] },
      { when: 'update runs twice', times: 2, exitCodes: [0, UPDATE_REFUSED] },
    ])('When $when', ({ times, exitCodes }) => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, updateLine({}), updateRunning(), { times });

          // Assert
          expect(result.git.exitCodes).toEqual(exitCodes);
          expect(result.ours.attempts.map(succeeded)).toEqual(exitCodes.map((code) => code === 0));
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const outsideOf = (dir: string): string => path.join(path.dirname(dir), 'outside');

/** `p` initialised and never cloned, beside a repository outside on `main` at the first commit. */
const beside =
  (lead: (dir: string, outside: string) => void, change: (dir: string) => void = () => {}) =>
  (dir: string): void => {
    registered(dir, [P]);
    theirs(dir, 'submodule', '-q', 'init');
    const outside = outsideOf(dir);
    theirs(dir, 'clone', '-q', PEER_URL, outside);
    theirs(outside, 'config', 'user.name', 'A');
    theirs(outside, 'config', 'user.email', 'a@x');
    theirs(outside, 'reset', '-q', '--hard', FIRST);
    makeDirectory(dir, 'p');
    lead(dir, outside);
    change(dir);
  };

const byAbsoluteFile = (dir: string, outside: string): void =>
  write(dir, 'p/.git', `gitdir: ${outside}/.git\n`);

const byRelativeFile = (dir: string): void => write(dir, 'p/.git', 'gitdir: ../../outside/.git\n');

const LEADS: ReadonlyArray<{
  readonly by: string;
  readonly lead: (dir: string, outside: string) => void;
}> = [
  { by: 'a file with an absolute path', lead: byAbsoluteFile },
  { by: 'a file with a relative path', lead: byRelativeFile },
  {
    by: 'a file over a repository that sets core.worktree',
    lead: (dir, outside) => {
      byAbsoluteFile(dir, outside);
      theirs(outside, 'config', 'core.worktree', outside);
    },
  },
  {
    by: 'a file over a linked worktree',
    lead: (dir, outside) => {
      const linked = `${outside}-linked`;
      theirs(outside, 'worktree', 'add', '-q', '--detach', linked, FIRST);
      writeFileSync(path.join(dir, 'p/.git'), readFileSync(path.join(linked, '.git')));
    },
  },
  {
    by: 'a link to the repository',
    lead: (dir, outside) => symlinkSync(path.join(outside, '.git'), path.join(dir, 'p/.git')),
  },
  {
    by: 'a link to a link to the repository',
    lead: (dir, outside) => {
      const hop = `${outside}-hop`;
      symlinkSync(path.join(outside, '.git'), hop);
      symlinkSync(hop, path.join(dir, 'p/.git'));
    },
  },
  {
    by: 'a link to a .git file',
    lead: (dir, outside) => {
      const file = `${outside}-file`;
      writeFileSync(file, `gitdir: ${outside}/.git\n`);
      symlinkSync(file, path.join(dir, 'p/.git'));
    },
  },
];

const updateThroughRepository =
  (options: SubmoduleUpdateOptions = {}, below = '.') =>
  async (ctx: Context): Promise<unknown> => {
    const repo = await openRepository({ cwd: path.join(ctx.layout.workDir as string, below) });
    try {
      return await repo.submodule.update(options);
    } finally {
      await repo.dispose();
    }
  };

const OPENINGS = [
  { through: 'a context', call: updateRunning },
  { through: 'openRepository', call: updateThroughRepository },
] as const;

const OUTSIDE_ROWS = [
  { given: 'the pin where the repository is', change: () => {}, options: {}, exitCode: 0 },
  { given: 'the pin moved', change: movePin('p'), options: {}, exitCode: 0 },
  {
    given: 'the pin moved, with --merge',
    change: movePin('p'),
    options: { mode: 'merge' },
    exitCode: 0,
  },
  {
    given: 'the pin moved and a file edited',
    change: inDir(movePin('p'), put('p/a', 'mine\n')),
    options: {},
    exitCode: UPDATE_REFUSED,
  },
] as const;

const workFilesOf = (dir: string): ReadonlyArray<string> =>
  ['a', 'b'].map((name) => {
    const file = path.join(dir, 'p', name);
    return lstatSync(file, { throwIfNoEntry: false }) === undefined
      ? ''
      : readFileSync(file, 'utf8');
  });

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update outside repository interop', () => {
  describe.each(
    LEADS.flatMap((lead) =>
      OUTSIDE_ROWS.flatMap((row) => OPENINGS.map((opening) => ({ ...lead, ...row, ...opening }))),
    ),
  )('Given $by and $given, through $through', ({ lead, change, options, call, exitCode }) => {
    describe('When update runs', () => {
      it(
        'Then the repository outside is left as git leaves it',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(beside(lead, change), updateLine(options), call(options));

          // Assert
          expect(result.git.exitCodes).toEqual([exitCode]);
          expect(result.ours.attempts.map(succeeded)).toEqual([exitCode === 0]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(outsideState(outsideOf(result.ours.dir))).toEqual(
            outsideState(outsideOf(result.git.dir)),
          );
          expect(workFilesOf(result.ours.dir)).toEqual(workFilesOf(result.git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });
});

/** A linked worktree of a superproject whose submodule was checked out there, then deinitialised. */
const linkedDeinitialised = (dir: string): void => {
  registered(dir, [P]);
  theirs(dir, 'worktree', 'add', '-q', '--detach', '../linked');
  const linked = path.join(dir, '../linked');
  theirs(linked, 'submodule', '-q', 'update', '--init');
  theirs(linked, 'submodule', '-q', 'deinit', '--all');
  symlinkSync('linked', path.join(dir, '../through'));
};

const linkedStateOf = (dir: string): ReadonlyArray<string> => {
  const site = path.dirname(dir);
  const module = path.join(dir, '.git/worktrees/linked/modules/p');
  return [
    path.join(site, 'linked/p/.git'),
    path.join(site, 'linked/p/a'),
    path.join(module, 'HEAD'),
    path.join(module, 'config'),
  ].map((file) =>
    lstatSync(file, { throwIfNoEntry: false }) === undefined
      ? ''
      : readFileSync(file, 'utf8')
          .replaceAll(site, '<site>')
          .split('\n')
          .filter((line) => !/^\t(logallrefupdates|ignorecase|precomposeunicode) = /.test(line))
          .join('\n'),
  );
};

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update linked worktree interop', () => {
  describe.each(['linked', 'through'])('Given a linked worktree opened at %s', (opened) => {
    describe('When update --init runs after deinit', () => {
      it(
        'Then .git names the module of that worktree',
        async () => {
          // Arrange
          const options = { init: true } as const;
          const sut = runBoth;

          // Act
          const result = await sut(
            linkedDeinitialised,
            ['-C', `../${opened}`, ...updateLine(options)],
            updateThroughRepository(options, `../${opened}`),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts.map(succeeded)).toEqual([true]);
          expect(linkedStateOf(result.ours.dir)).toEqual(linkedStateOf(result.git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const MOVED_URL = 'http://peer.example/moved/.git';
const SYNC_REFUSED = 128;

const sync =
  (options: SubmoduleSyncOptions = {}) =>
  (ctx: Context): Promise<SubmoduleSyncResult> =>
    submoduleSync(ctx, options);

const syncArgs = (options: SubmoduleSyncOptions = {}): ReadonlyArray<string> => [
  'submodule',
  '-q',
  'sync',
  ...(options.recursive === true ? ['--recursive'] : []),
  '--',
  ...(options.paths ?? []),
];

const list = (ctx: Context): Promise<SubmoduleListResult> => submoduleList(ctx);

/** Every url of `.gitmodules` moved, so that what `sync` writes shows. */
const syncedPaths = (attempted: Attempt | undefined): ReadonlyArray<string> | undefined =>
  attempted !== undefined && 'result' in attempted
    ? (attempted.result as SubmoduleSyncResult).entries.map((entry) => entry.path)
    : undefined;

const moved = rewriteGitmodules((current) => current.replaceAll(PEER_URL, MOVED_URL));

/** The superproject `updated` made, its urls moved, then `spoil`ed. */
const movedCheckout =
  (spoil: (dir: string) => void = () => {}) =>
  (dir: string): void => {
    updated(dir, [{ name: 'm', path: 'p' }]);
    moved(dir);
    spoil(dir);
  };

/** The files of a repository a submodule carries in its own `.git` directory or beside the site. */
const fileAt = (dir: string, file: string): string => readFileSync(path.join(dir, file), 'latin1');

const remoteOfFile = (dir: string, file: string): ReadonlyArray<string> =>
  fileAt(dir, file)
    .split('\n')
    .filter((line) => line.startsWith('[remote ') || line.startsWith('\turl = '));

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule sync interop', () => {
  describe.each(REGISTRABLE)('Given the submodule %j with a moved url', (name) => {
    describe('When sync runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(inDir(seeded(own(name)), moved), syncArgs(), sync());

          // Assert
          expect(result.ours.state).toEqual(result.git.state);
          expect(result.ours.attempts.map(succeeded)).toEqual([result.git.exitCodes[0] === 0]);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a .git file that leads nowhere',
      spoil: put('p/.git', 'gitdir: ../nowhere\n'),
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a .git file that is garbage',
      spoil: put('p/.git', 'garbage\n'),
      refusal: { code: 'NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a link at the path',
      spoil: inDir(drop('p'), (dir) => symlinkSync('k', path.join(dir, 'p'))),
      refusal: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'p' },
    },
  ])('Given $given', ({ spoil, refusal }) => {
    describe('When sync runs', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(movedCheckout(spoil), syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([SYNC_REFUSED]);
          expect(result.ours.attempts).toEqual([{ error: refusal }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { given: 'no .git', spoil: drop('p/.git') },
    {
      given: 'an empty directory for p',
      spoil: inDir(drop('p'), (dir) => mkdirSync(path.join(dir, 'p'))),
    },
    {
      given: 'an empty directory for .git',
      spoil: inDir(drop('p/.git'), (dir) => mkdirSync(path.join(dir, 'p/.git'))),
    },
  ])('Given $given', ({ spoil }) => {
    describe('When sync runs', () => {
      it(
        'Then the module keeps its url',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(movedCheckout(spoil), syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([
            {
              result: { entries: [{ name: 'm', path: 'p', url: MOVED_URL, syncedRemote: false }] },
            },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a .git file that names the module of another name', () => {
    describe('When sync runs', () => {
      it(
        'Then that module gets the url',
        async () => {
          // Arrange
          const seed = (dir: string): void => {
            updated(dir, [{ name: 'm', path: 'p' }, own('q')]);
            moved(dir);
            writeFileSync(path.join(dir, 'p/.git'), 'gitdir: ../.git/modules/q\n');
          };
          const sut = runBoth;

          // Act
          const result = await sut(seed, syncArgs({ paths: ['p'] }), sync({ paths: ['p'] }));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a submodule carrying its own repository', () => {
    describe('When sync runs', () => {
      it(
        'Then that repository gets the url',
        async () => {
          // Arrange
          const seed = (dir: string): void => {
            embedded(dir, [P]);
            theirs(dir, 'submodule', '-q', 'init');
            moved(dir);
          };
          const sut = runBoth;

          // Act
          const result = await sut(seed, syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(remoteOfFile(result.ours.dir, 'p/.git/config')).toEqual(
            remoteOfFile(result.git.dir, 'p/.git/config'),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  const movedThree = (change: (dir: string) => void): ((dir: string) => void) =>
    initialised(inDir(moved, change));

  describe.each([
    {
      given: 'a row without a gitlink',
      seed: movedThree(dropGitlinkB),
      paths: undefined,
      synced: ['a', 'c'],
    },
    {
      given: 'a gitlink without a row',
      seed: movedThree(inDir(withoutRowB, moved)),
      paths: undefined,
      synced: ['a', 'c'],
    },
    { given: 'a tracked file named', seed: movedThree(() => {}), paths: ['a', 'k'], synced: ['a'] },
    {
      given: 'an unmerged gitlink',
      seed: movedThree(unmerge('b')),
      paths: undefined,
      synced: ['a', 'b', 'c'],
    },
    {
      given: '.gitmodules removed from the work tree',
      seed: movedThree(removeGitmodules),
      paths: undefined,
      synced: ['a', 'b', 'c'],
    },
    {
      given: 'an unmerged .gitmodules',
      seed: movedThree(unmerge('.gitmodules')),
      paths: undefined,
      synced: [],
    },
    {
      given: 'two rows for one path',
      seed: movedThree(rowB2),
      paths: undefined,
      synced: ['a', 'c'],
    },
    {
      given: 'a row without a url',
      seed: movedThree(
        rewriteGitmodules((current) => current.replace(`\turl = ${MOVED_URL}\n`, '')),
      ),
      paths: undefined,
      synced: ['a', 'b', 'c'],
    },
    {
      given: 'a deactivated submodule with a url',
      seed: movedThree((dir) => theirs(dir, 'config', 'submodule.a.active', 'false')),
      paths: undefined,
      synced: ['b', 'c'],
    },
    {
      given: 'an active submodule without a url',
      seed: three(inDir(moved, (dir) => theirs(dir, 'config', 'submodule.a.active', 'true'))),
      paths: undefined,
      synced: ['a'],
    },
    {
      given: 'an active submodule with a url without a value',
      seed: three(
        inDir(moved, (dir) =>
          appendFileSync(
            path.join(dir, '.git/config'),
            '[submodule "a"]\n\tactive = true\n\turl\n',
          ),
        ),
      ),
      paths: undefined,
      synced: ['a'],
    },
  ])('Given $given', ({ seed, paths, synced }) => {
    describe('When sync runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const options = paths === undefined ? {} : { paths };
          const sut = runBoth;

          // Act
          const result = await sut(seed, syncArgs(options), sync(options));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts.map(syncedPaths)).toEqual([synced]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given an unknown path named after a good one', () => {
    describe('When sync runs', () => {
      it(
        'Then both tools refuse and write nothing',
        async () => {
          // Arrange
          const options = { paths: ['a', 'nope'] };
          const sut = runBoth;

          // Act
          const result = await sut(
            movedThree(() => {}),
            syncArgs(options),
            sync(options),
          );

          // Assert
          expect(result.git.exitCodes).toEqual([1]);
          expect(result.ours.attempts).toEqual([noMatch('nope')]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a url without a value that nothing else activates', () => {
    describe('When sync runs', () => {
      it(
        'Then both tools refuse and write nothing',
        async () => {
          // Arrange
          const seed = three(
            inDir(moved, (dir) =>
              appendFileSync(path.join(dir, '.git/config'), '[submodule "a"]\n\turl\n'),
            ),
          );
          const sut = runBoth;

          // Act
          const result = await sut(seed, syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([SYNC_REFUSED]);
          expect(result.ours.attempts).toMatchObject([
            { error: { code: 'CONFIG_MISSING_VALUE', key: 'submodule.a.url' } },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  const remotes =
    (arrange: (checkout: string) => void) =>
    (dir: string): void =>
      movedCheckout(() => arrange(path.join(dir, 'p')))(dir);

  describe.each([
    {
      given: 'one remote that is not origin',
      arrange: (checkout: string): void => {
        theirs(checkout, 'remote', 'rename', 'origin', 'upstream');
      },
    },
    {
      given: 'a branch that follows another remote',
      arrange: (checkout: string): void => {
        theirs(checkout, 'remote', 'add', 'other', 'http://peer.example/other/.git');
        theirs(checkout, 'checkout', '-q', '-b', 'topic');
        theirs(checkout, 'config', 'branch.topic.remote', 'other');
      },
    },
    {
      given: 'a remote that already has the new url',
      arrange: (checkout: string): void => {
        theirs(checkout, 'remote', 'add', 'other', MOVED_URL);
      },
    },
  ])('Given a checkout with $given', ({ arrange }) => {
    describe('When sync runs', () => {
      it(
        'Then the remote git picks gets the url',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(remotes(arrange), syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  /** `a` at its own path and `a` with a final CR at `p`, both initialised and updated by git. */
  const twins = (dir: string): void => {
    updated(dir, [own('a'), { name: 'a\r', path: 'p', pin: SECOND }]);
    for (const name of ['a', 'a\r']) {
      theirs(
        dir,
        'config',
        '-f',
        '.gitmodules',
        `submodule.${name}.url`,
        `${MOVED_URL}/${name.length}`,
      );
    }
  };

  describe('Given submodules a and a with a final CR', () => {
    describe('When sync runs', () => {
      it(
        'Then both urls are registered and the remote of a alone is written',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(twins, syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a submodule with a final CR alone, its update refused', () => {
    describe('When sync runs', () => {
      it(
        'Then both tools refuse after registering the url',
        async () => {
          // Arrange
          const seed = (dir: string): void => {
            registered(dir, [{ name: 'a\r', path: 'p' }]);
            spawnGit(dir, ['submodule', '-q', 'update', '--init']);
            moved(dir);
          };
          const sut = runBoth;

          // Act
          const result = await sut(seed, syncArgs(), sync());

          // Assert
          expect(result.git.exitCodes).toEqual([SYNC_REFUSED]);
          expect(result.ours.attempts).toEqual([
            { error: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' } },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  const outsideWorktree = (dir: string): void => {
    const site = path.dirname(dir);
    registered(dir, [{ name: 'm', path: 'p' }]);
    theirs(dir, 'submodule', '-q', 'init');
    theirs(site, 'clone', '-q', PEER_URL, 'outside');
    theirs(path.join(site, 'outside'), 'worktree', 'add', '-q', '--detach', '../wt', FIRST);
    mkdirSync(path.join(dir, 'p'), { recursive: true });
    writeFileSync(path.join(dir, 'p/.git'), 'gitdir: ../../outside/.git/worktrees/wt\n');
    moved(dir);
  };

  const outsideClone = (dir: string): void => {
    const site = path.dirname(dir);
    registered(dir, [{ name: 'm', path: 'p' }]);
    theirs(dir, 'submodule', '-q', 'init');
    theirs(site, 'clone', '-q', PEER_URL, 'outside');
    mkdirSync(path.join(dir, 'p'), { recursive: true });
    writeFileSync(path.join(dir, 'p/.git'), 'gitdir: ../../outside/.git\n');
    moved(dir);
  };

  describe.each([
    { given: 'a repository outside', seed: outsideClone, options: {} },
    {
      given: 'a repository outside, recursively',
      seed: outsideClone,
      options: { recursive: true },
    },
    { given: 'a linked worktree outside', seed: outsideWorktree, options: {} },
  ])('Given a .git file that leads to $given', ({ seed, options }) => {
    describe('When sync runs', () => {
      it(
        'Then the config outside is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, syncArgs(options), sync(options));

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts.map(succeeded)).toEqual([true]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(outsideState(path.join(path.dirname(result.ours.dir), 'outside'))).toEqual(
            outsideState(path.join(path.dirname(result.git.dir), 'outside')),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  /** `lib`, itself holding the submodule `in`, then `zed`, all checked out and moved. */
  const nested =
    (spoil: (dir: string) => void = () => {}) =>
    (dir: string): void => {
      const lib = path.join(path.dirname(dir), 'lib');
      based(lib);
      theirs(lib, 'submodule', '-q', 'add', PEER_URL, 'in');
      theirs(lib, 'commit', '-q', '-m', 'in');
      based(dir);
      theirs(dir, 'submodule', '-q', 'add', '../lib', 'lib');
      theirs(dir, 'submodule', '-q', 'add', PEER_URL, 'zed');
      theirs(dir, 'commit', '-q', '-m', 'super');
      theirs(dir, 'submodule', '-q', 'update', '--init', '--recursive');
      theirs(dir, 'config', '-f', '.gitmodules', 'submodule.zed.url', MOVED_URL);
      theirs(path.join(dir, 'lib'), 'config', '-f', '.gitmodules', 'submodule.in.url', MOVED_URL);
      spoil(dir);
    };

  const innerModuleRemote = (dir: string): ReadonlyArray<string> =>
    remoteOfFile(dir, '.git/modules/lib/modules/in/config');

  describe.each([
    { given: 'a path filter', spoil: () => {}, options: { paths: ['lib'] }, exitCode: 0 },
    {
      given: 'a later submodule whose .git is garbage',
      spoil: put('zed/.git', 'garbage\n'),
      options: {},
      exitCode: SYNC_REFUSED,
    },
  ])('Given nested submodules and $given', ({ spoil, options, exitCode }) => {
    describe('When sync runs recursively', () => {
      it(
        'Then the nested level is synced as git syncs it',
        async () => {
          // Arrange
          const recursive = { ...options, recursive: true };
          const sut = runBoth;

          // Act
          const result = await sut(nested(spoil), syncArgs(recursive), sync(recursive));

          // Assert
          expect(result.git.exitCodes).toEqual([exitCode]);
          expect(result.ours.attempts.map(succeeded)).toEqual([exitCode === 0]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(innerModuleRemote(result.ours.dir)).toEqual(innerModuleRemote(result.git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const listedPaths = (attempted: Attempt | undefined): ReadonlyArray<string> | undefined =>
  attempted !== undefined && 'result' in attempted
    ? (attempted.result as SubmoduleListResult).entries.map((entry) => entry.path)
    : undefined;

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule list interop', () => {
  describe.each([
    {
      given: 'a .git file that leads nowhere',
      spoil: put('p/.git', 'gitdir: ../nowhere\n'),
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a .git file that is garbage',
      spoil: put('p/.git', 'garbage\n'),
      refusal: { code: 'NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a .git that leads nowhere in a deactivated submodule',
      spoil: inDir(put('p/.git', 'garbage\n'), (dir) =>
        theirs(dir, 'config', 'submodule.m.active', 'false'),
      ),
      refusal: { code: 'NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a link at the path',
      spoil: inDir(drop('p'), (dir) => symlinkSync('k', path.join(dir, 'p'))),
      refusal: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'p' },
    },
  ])('Given $given', ({ spoil, refusal }) => {
    describe('When list runs', () => {
      it(
        'Then both tools refuse',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(movedCheckout(spoil), ['submodule', 'status'], list);

          // Assert
          expect(result.git.exitCodes).toEqual([128]);
          expect(result.ours.attempts).toEqual([{ error: refusal }]);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ...REGISTRABLE.map((name) => ({
      given: JSON.stringify(name),
      seed: seeded(own(name)),
      paths: [name],
    })),
    {
      given: 'a and a with a final CR',
      seed: (dir: string): void =>
        updated(dir, [own('a'), { name: 'a\r', path: 'p', pin: SECOND }]),
      paths: ['a', 'p'],
    },
    {
      given: 'a .git file that names a repository outside',
      seed: (dir: string): void => {
        updated(dir, [P]);
        theirs(path.dirname(dir), 'clone', '-q', PEER_URL, 'outside');
        writeFileSync(path.join(dir, 'p/.git'), 'gitdir: ../../outside/.git\n');
      },
      paths: ['p'],
    },
  ])('Given $given', ({ seed, paths }) => {
    describe('When list runs', () => {
      it(
        'Then both tools answer',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, ['submodule', 'status'], list);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(listedPaths(result.ours.attempts[0])).toEqual(paths);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const deinitCall = (options: SubmoduleDeinitOptions) => (ctx: Context) =>
  submoduleDeinit(ctx, options);

/** git's `deinit` and the same call of tsgit, over paths or over every submodule. */
const DOT_GIT_OF_P = expect.stringMatching(/\/p\/\.git$/);

const deinitOf = (paths: ReadonlyArray<string>, { force = false } = {}) => ({
  args: ['submodule', '-q', 'deinit', ...(force ? ['-f'] : []), '--', ...paths],
  call: deinitCall({ paths, force }),
});
const DEINIT_ALL = {
  args: ['submodule', '-q', 'deinit', '--all'],
  call: deinitCall({ all: true }),
};

const changed =
  (change: (dir: string) => void, subs: ReadonlyArray<Sub> = [P]) =>
  (dir: string): void => {
    updated(dir, subs);
    change(dir);
  };

const atP = (dir: string, ...parts: ReadonlyArray<string>): string => path.join(dir, 'p', ...parts);

const removeDotGit = (dir: string): void => rmSync(atP(dir, '.git'));

const stageGitlinkOnly = (dir: string): void => {
  theirs(dir, 'update-ref', 'HEAD', 'HEAD~1');
};

const stageNewPin = (dir: string): void => {
  theirs(atP(dir), 'checkout', '-q', SECOND);
  theirs(dir, 'add', 'p');
};

const editGitmodules = (dir: string): void => {
  appendFileSync(path.join(dir, '.gitmodules'), '# edited\n');
};

const leaveWithoutCommit = (dir: string): void => {
  theirs(dir, 'symbolic-ref', 'HEAD', 'refs/heads/unborn');
};

const UNCOMMITTED = [
  { given: 'the gitlink staged and not committed', change: stageGitlinkOnly },
  { given: 'a new pin staged and not committed', change: stageNewPin },
  { given: '.gitmodules edited and not staged', change: editGitmodules },
  { given: 'no commit yet', change: leaveWithoutCommit },
];

const dirty = { error: { code: 'SUBMODULE_HAS_MODIFICATIONS', path: 'p' } };

const emptyByHand = (dir: string): void => {
  rmSync(atP(dir), { recursive: true });
  mkdirSync(atP(dir));
};

const repositoryBesideModule = (dir: string): void => {
  theirs(dir, 'clone', '-q', PEER_URL, 'scratch');
  removeDotGit(dir);
  renameSync(path.join(dir, 'scratch/.git'), atP(dir, '.git'));
  rmSync(path.join(dir, 'scratch'), { recursive: true });
};

const directoryAsDotGit = (dir: string): void => {
  removeDotGit(dir);
  mkdirSync(atP(dir, '.git'));
};

const unmergeBehindFile = (dir: string): void => {
  const [, gitlinkId] = theirs(dir, 'ls-files', '-s', '--', 'p').split(/\s+/);
  const [, blobId] = theirs(dir, 'ls-files', '-s', '--', 'k').split(/\s+/);
  theirs(dir, 'update-index', '--force-remove', 'p');
  const stages = `100644 ${blobId} 2\tp\n160000 ${gitlinkId} 3\tp\n`;
  runGit(['-C', dir, 'update-index', '--index-info'], { input: stages });
  write(dir, 'p/mine', 'mine\n');
};

const TWO_A: ReadonlyArray<Sub> = [own('a'), { name: 'a\r', path: 'p', pin: SECOND }];

/** git registers the name with a final CR and fails to check it out. */
const carriageReturnAlone = (dir: string): void => {
  registered(dir, [{ name: 'a\r', path: 'p' }]);
  expect(spawnGit(dir, ['submodule', '-q', 'update', '--init']).exitCode).toBe(128);
};

const initThree = three((dir) => theirs(dir, 'submodule', '-q', 'init'));
const initThreeWithoutB = three((dir) => {
  theirs(dir, 'submodule', '-q', 'init');
  theirs(dir, 'update-index', '--force-remove', 'b');
});

interface DeinitRow {
  readonly given: string;
  readonly seed: (dir: string) => void;
  readonly paths: ReadonlyArray<string>;
  readonly force?: boolean;
}

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule deinit interop', () => {
  describe.each([
    { given: '.git missing and the files there', seed: changed(removeDotGit) },
    {
      given: '.git missing and the module on another commit',
      seed: changed((dir) => {
        removeDotGit(dir);
        theirs(dir, '--git-dir=.git/modules/p', 'update-ref', '--no-deref', 'HEAD', SECOND);
      }),
    },
    ...UNCOMMITTED.map(({ given, change }) => ({ given, seed: changed(change) })),
    {
      given: 'an unmerged gitlink on both sides and an untracked file',
      seed: changed((dir) => {
        unmerge('p')(dir);
        write(dir, 'p/mine', 'mine\n');
      }),
    },
  ])('Given $given', ({ seed }) => {
    describe('When deinit names it', () => {
      it(
        'Then both tools refuse and the files stay',
        async () => {
          // Arrange
          const { args, call } = deinitOf(['p']);
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([128]);
          expect(result.ours.attempts).toEqual([dirty]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(lstatSync(path.join(result.ours.dir, 'p/a')).isFile()).toBe(true);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(UNCOMMITTED)('Given $given', ({ change }) => {
    describe('When deinit names it with force', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const { args, call } = deinitOf(['p'], { force: true });
          const sut = runBoth;

          // Act
          const result = await sut(changed(change), args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([
            { result: { entries: [{ name: 'p', path: 'p', url: PEER_URL, cleared: true }] } },
          ]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: '.gitmodules edited and staged',
      seed: changed((dir) => {
        editGitmodules(dir);
        theirs(dir, 'add', '.gitmodules');
      }),
      paths: ['p'],
      force: false,
    },
    { given: 'a directory emptied by hand', seed: changed(emptyByHand), paths: ['p'] },
    {
      given: 'a missing directory',
      seed: changed((dir) => rmSync(atP(dir), { recursive: true })),
      paths: ['p'],
    },
    {
      given: 'a missing directory and no parent',
      seed: changed(
        (dir) => rmSync(path.join(dir, 'q'), { recursive: true }),
        [{ name: 'p', path: 'q/p' }],
      ),
      paths: ['q/p'],
    },
    {
      given: 'a file at the path',
      seed: (dir: string): void => {
        registered(dir, [P]);
        theirs(dir, 'submodule', '-q', 'init');
        rmSync(atP(dir), { recursive: true, force: true });
        write(dir, 'p', 'mine\n');
      },
      paths: ['p'],
    },
    {
      given: 'a .git leading nowhere, with force',
      seed: changed((dir) => writeFileSync(atP(dir, '.git'), 'gitdir: ../nowhere\n')),
      paths: ['p'],
      force: true,
    },
    {
      given: 'a garbage .git, with force',
      seed: changed((dir) => writeFileSync(atP(dir, '.git'), 'garbage\n')),
      paths: ['p'],
      force: true,
    },
    {
      given: 'a repository of its own and no module',
      seed: (dir: string): void => embedded(dir, [P]),
      paths: ['p'],
    },
    { given: 'a and a with a final CR, at p', seed: changed(() => {}, TWO_A), paths: ['p'] },
    {
      given: 'a and a with a final CR, at p with force',
      seed: changed(() => {}, TWO_A),
      paths: ['p'],
      force: true,
    },
    {
      given: 'a alone with a final CR, never checked out, with force',
      seed: carriageReturnAlone,
      paths: ['p'],
      force: true,
    },
    ...REGISTRABLE.map((name) => ({
      given: `the submodule ${JSON.stringify(name)}`,
      seed: seeded(own(name)),
      paths: [name],
    })),
  ] as ReadonlyArray<DeinitRow>)('Given $given', ({ seed, paths, force }) => {
    describe('When deinit names it', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const { args, call } = deinitOf(paths, { force });
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: expect.anything() }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a .git leading nowhere',
      seed: changed((dir) => writeFileSync(atP(dir, '.git'), 'gitdir: ../nowhere\n')),
      paths: ['p'],
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a garbage .git',
      seed: changed((dir) => writeFileSync(atP(dir, '.git'), 'garbage\n')),
      paths: ['p'],
      refusal: { code: 'NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a alone with a final CR, never checked out',
      seed: carriageReturnAlone,
      paths: ['p'],
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' },
    },
    {
      given: 'a and a with a final CR, at the shorter name',
      seed: changed(() => {}, TWO_A),
      paths: ['a'],
      refusal: { code: 'SUBMODULE_HAS_MODIFICATIONS', path: 'a' },
    },
    {
      given: 'a link at the path, with force',
      seed: changed((dir) => {
        mkdirSync(path.join(dir, 'elsewhere'));
        rmSync(atP(dir), { recursive: true });
        symlinkSync('elsewhere', atP(dir));
      }),
      paths: ['p'],
      force: true,
      refusal: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'p' },
    },
  ])('Given $given', ({ seed, paths, refusal, force }) => {
    describe('When deinit names it', () => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const { args, call } = deinitOf(paths, { force });
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([128]);
          expect(result.ours.attempts).toEqual([{ error: refusal }]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a repository of its own beside its module',
      spoil: repositoryBesideModule,
      refusal: { code: 'DIRECTORY_NOT_EMPTY', path: DOT_GIT_OF_P },
    },
    {
      given: 'an empty directory as .git',
      spoil: directoryAsDotGit,
      refusal: { code: 'PERMISSION_DENIED', path: DOT_GIT_OF_P },
    },
  ])('Given $given', ({ spoil, refusal }) => {
    describe.each([{ force: false }, { force: true }])(
      'When deinit runs, force $force',
      (options) => {
        it(
          'Then both tools refuse and the files stay',
          async () => {
            // Arrange
            const { args, call } = deinitOf(['p'], options);
            const sut = runBoth;

            // Act
            const result = await sut(changed(spoil), args, call);

            // Assert
            expect(result.git.exitCodes).toEqual([128]);
            expect(result.ours.attempts).toEqual([{ error: refusal }]);
            expect(result.ours.state).toEqual(result.git.state);
            expect(lstatSync(path.join(result.ours.dir, 'p/a')).isFile()).toBe(true);
          },
          ROW_TIMEOUT,
        );
      },
    );
  });

  describe.each([
    { given: 'a row without a gitlink, all', seed: initThreeWithoutB, verb: DEINIT_ALL, exit: 0 },
    {
      given: 'a row without a gitlink, b',
      seed: initThreeWithoutB,
      verb: deinitOf(['b']),
      exit: 1,
      refusal: noMatch('b').error,
    },
    {
      given: 'a row without a gitlink, a and b',
      seed: initThreeWithoutB,
      verb: deinitOf(['a', 'b']),
      exit: 1,
      refusal: noMatch('b').error,
    },
    {
      given: 'a path the index does not hold',
      seed: initThree,
      verb: deinitOf(['a', 'nope']),
      exit: 1,
      refusal: noMatch('nope').error,
    },
    { given: 'a tracked file', seed: initThree, verb: deinitOf(['k']), exit: 0 },
    {
      given: 'a submodule and a tracked file',
      seed: initThree,
      verb: deinitOf(['a', 'k']),
      exit: 0,
    },
    {
      given: 'paths out of index order',
      seed: initThree,
      verb: deinitOf(['c', 'b', 'a']),
      exit: 0,
    },
    {
      given: 'a gitlink without a row',
      seed: three((dir) => {
        theirs(dir, 'submodule', '-q', 'init');
        theirs(dir, 'update-index', '--add', '--cacheinfo', `160000,${FIRST},m`);
        write(dir, 'm/mine', 'mine\n');
      }),
      verb: DEINIT_ALL,
      exit: 0,
    },
    {
      given: 'a file on our side and the gitlink on theirs, by name',
      seed: changed(unmergeBehindFile),
      verb: deinitOf(['p']),
      exit: 0,
    },
    {
      given: 'a file on our side and the gitlink on theirs, all',
      seed: changed(unmergeBehindFile),
      verb: DEINIT_ALL,
      exit: 0,
    },
  ])('Given $given', ({ seed, verb, exit, refusal }) => {
    describe('When deinit runs', () => {
      it(
        'Then the state is the one git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, verb.args, verb.call);

          // Assert
          expect(result.git.exitCodes).toEqual([exit]);
          expect(refusalIn(result.ours.attempts[0])).toEqual(refusal);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a .git file that names a repository outside',
      point: (checkout: string) => write(checkout, '.git', 'gitdir: ../../outside/.git\n'),
    },
    {
      given: 'a .git that links to a file naming a repository outside',
      point: (checkout: string) => {
        write(path.dirname(checkout), '../pointer', 'gitdir: ../../outside/.git\n');
        mkdirSync(checkout, { recursive: true });
        symlinkSync('../../pointer', path.join(checkout, '.git'));
      },
    },
    {
      given: 'a .git that links to a repository outside',
      point: (checkout: string) => {
        mkdirSync(checkout, { recursive: true });
        symlinkSync('../../outside/.git', path.join(checkout, '.git'));
      },
    },
  ])('Given $given', ({ point }) => {
    describe.each([
      { how: 'clean', edit: false, force: false, exit: 0 },
      {
        how: 'edited',
        edit: true,
        force: false,
        exit: 128,
        refusal: { code: 'SUBMODULE_HAS_MODIFICATIONS', path: 'p' },
      },
      { how: 'edited, with force', edit: true, force: true, exit: 0 },
    ])('When deinit runs, $how', ({ edit, force, exit, refusal }) => {
      it(
        'Then the superproject and the outside directory are as git leaves them',
        async () => {
          // Arrange
          const seed = (dir: string): void => {
            outside(point)(dir);
            if (edit) write(dir, 'p/a', 'edited\n');
          };
          const { args, call } = deinitOf(['p'], { force });
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([exit]);
          expect(refusalIn(result.ours.attempts[0])).toEqual(refusal);
          expect(result.ours.state).toEqual(result.git.state);
          expect(outsideStateBeside(result.ours.dir)).toEqual(outsideStateBeside(result.git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const readingP = (climbing: ClimbingPointer) => (dir: string) => {
  updated(dir, [own('p')]);
  throughClimbingPointer(dir, 'p', climbing);
};

const withoutTheRepository = (climbing: ClimbingPointer) => (dir: string) => {
  readingP(climbing)(dir);
  rmSync(path.join(dir, climbing.real), { recursive: true });
};

const configOfReal = (dir: string, { real }: ClimbingPointer): string =>
  readFileSync(path.join(dir, real, 'config'), 'utf8');

interface DotGitCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly call: (ctx: Context) => Promise<unknown>;
}

const COMMANDS_THAT_READ_DOT_GIT: ReadonlyArray<DotGitCommand> = [
  { command: 'rm', args: ['rm', '-q', '--', 'p'], call: remove('p') },
  {
    command: 'add',
    args: ['add', '--', 'p'],
    call: (ctx: Context) => addPaths(ctx, ['p']),
  },
  { command: 'submodule update', args: ['submodule', '-q', 'update'], call: submoduleUpdate },
  { command: 'submodule sync', args: syncArgs(), call: sync() },
  { command: 'submodule list', args: ['submodule', 'status'], call: list },
  { command: 'submodule deinit', ...deinitOf(['p']) },
];

describe.skipIf(!GIT_AVAILABLE || !POSIX)('a gitdir line that climbs after a link', () => {
  describe.each(CLIMBING_POINTERS)('Given a .git file that climbs after a link, $given', (row) => {
    describe.each(COMMANDS_THAT_READ_DOT_GIT)('When $command runs', ({ args, call }) => {
      it(
        'Then it reads the repository git reads and leaves the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(readingP(row), args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts.map(refusalIn)).toEqual([undefined]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(outsideStateBeside(result.ours.dir)).toEqual(outsideStateBeside(result.git.dir));
          expect(configOfReal(result.ours.dir, row)).toBe(configOfReal(result.git.dir, row));
        },
        ROW_TIMEOUT,
      );
    });

    describe.each(COMMANDS_THAT_READ_DOT_GIT)(
      'When $command runs and only the decoy is there',
      ({ args, call }) => {
        it(
          'Then both tools answer or refuse alike',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(withoutTheRepository(row), args, call);

            // Assert
            expect(result.ours.attempts.map(succeeded)).toEqual(
              result.git.exitCodes.map((exitCode) => exitCode === 0),
            );
            expect(result.ours.state).toEqual(result.git.state);
            expect(outsideStateBeside(result.ours.dir)).toEqual(outsideStateBeside(result.git.dir));
          },
          ROW_TIMEOUT,
        );
      },
    );
  });
});

const LINKS_TRIED = 64;

const readingFrom =
  (pointer: string, ...before: ReadonlyArray<(dir: string) => void>) =>
  (dir: string): void => {
    updated(dir, [own('p')]);
    for (const step of before) step(dir);
    writeFileSync(path.join(dir, 'p/.git'), `gitdir: ${pointer}\n`);
  };

const isFollowed = (at: string): boolean => {
  try {
    return statSync(at).isDirectory();
  } catch {
    return false;
  }
};

/** `p` read through a chain of as many links as the host follows, and `past` more. */
const throughLinks =
  (past: number) =>
  (dir: string): void => {
    updated(dir, [own('p')]);
    const links = path.join(dir, '.git/links');
    mkdirSync(links);
    for (let at = 1; at <= LINKS_TRIED; at++) {
      symlinkSync(at === 1 ? '../modules/p' : `h${at - 1}`, path.join(links, `h${at}`));
    }
    const lengths = Array.from({ length: LINKS_TRIED }, (_, index) => index + 1);
    const followed = lengths.filter((at) => isFollowed(path.join(links, `h${at}`))).length;
    writeFileSync(path.join(dir, 'p/.git'), `gitdir: ../.git/links/h${followed + past}\n`);
  };

const LONG_NAME = 'a'.repeat(256);
const LONGER_THAN_ANY_PATH = `../.git/modules/p/${'refs/../'.repeat(600)}.`;

const lockedAway = (dir: string): void => {
  mkdirSync(path.join(dir, '.git/lock'));
  renameSync(path.join(dir, '.git/modules/p'), path.join(dir, '.git/lock/p'));
};

const LOCKED: Sealed = { at: '.git/lock', mode: 0o000, restored: 0o755 };

const POINTERS_THE_HOST_REFUSES: ReadonlyArray<{
  readonly given: string;
  readonly seed: (dir: string) => void;
}> = [
  { given: 'a name of 256 characters', seed: readingFrom(`../${LONG_NAME}`) },
  { given: 'a spelling longer than any path', seed: readingFrom(LONGER_THAN_ANY_PATH) },
  { given: 'one link more than the host follows', seed: throughLinks(1) },
  {
    given: 'a commondir of 256 characters',
    seed: readingFrom('../.git/modules/p', (dir) =>
      writeFileSync(path.join(dir, '.git/modules/p/commondir'), `${LONG_NAME}\n`),
    ),
  },
];

const READERS_AND_MOVERS: ReadonlyArray<DotGitCommand> = [
  { command: 'status', args: ['status', '--porcelain'], call: (ctx: Context) => status(ctx) },
  { command: 'mv', args: ['mv', 'p', 'q'], call: (ctx: Context) => mv(ctx, ['p'], 'q') },
];

const NO_REPOSITORY = { error: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' } };

describe.skipIf(!GIT_AVAILABLE || !POSIX)('a pointer the host refuses', () => {
  describe.each(POINTERS_THE_HOST_REFUSES)('Given a .git file through $given', ({ seed }) => {
    describe.each(READERS_AND_MOVERS)('When $command runs', ({ args, call }) => {
      it(
        'Then both tools refuse and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([128]);
          expect(result.ours.attempts).toEqual([NO_REPOSITORY]);
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a .git file through as many links as the host follows', () => {
    describe.each(READERS_AND_MOVERS)('When $command runs', ({ args, call }) => {
      it(
        'Then both tools answer or refuse alike and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(throughLinks(0), args, call);

          // Assert
          expect(result.ours.attempts.map(succeeded)).toEqual(
            result.git.exitCodes.map((exitCode) => exitCode === 0),
          );
          expect(result.ours.state).toEqual(result.git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(process.getuid?.() === 0)(
    'Given a .git file through a directory that may not be searched',
    () => {
      describe.each(READERS_AND_MOVERS)('When $command runs', ({ args, call }) => {
        it(
          'Then both tools refuse and leave the same state',
          async () => {
            // Arrange
            const sut = runBoth;
            const seed = readingFrom('../.git/lock/p', lockedAway);

            // Act
            const result = await sut(
              seed,
              gitUnder(LOCKED, args.join(' ')),
              callUnder(LOCKED, call),
            );

            // Assert
            expect(result.git.exitCodes).toEqual([128]);
            expect(result.ours.attempts).toEqual([NO_REPOSITORY]);
            expect(result.ours.state).toEqual(result.git.state);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});

/** Two names that a path may hold, and a link to cross them in one letter. */
const STEP = `${'a'.repeat(200)}/${'b'.repeat(200)}`;
/** Together longer than a path may be on any POSIX host, and fewer links than git follows. */
const STEPS = 12;

const deepPlace = (): string => path.join(path.dirname(upstream), 'deep');

/** A repository at `FIRST`, its real path longer than the host takes; the answer spells it through links. */
const buildDeepRepository = (): string => {
  const top = deepPlace();
  mkdirSync(top);
  theirs(top, 'clone', '-q', PEER_URL, 'clone');
  theirs(path.join(top, 'clone'), 'checkout', '-q', FIRST);
  let at = top;
  for (let step = 0; step < STEPS; step++) {
    mkdirSync(path.join(at, STEP), { recursive: true });
    symlinkSync(STEP, path.join(at, 'l'));
    at = path.join(at, 'l');
  }
  const repository = path.join(at, 'repo');
  renameSync(path.join(top, 'clone/.git'), repository);
  return repository;
};

/** Brings each step back to the top, so that the removal of the sites can name what it removes. */
const flattenDeepPlace = (): void => {
  let at = deepPlace();
  for (let step = 0; step < STEPS; step++) {
    const flat = path.join(deepPlace(), `step-${step}`);
    renameSync(path.join(at, STEP), flat);
    at = flat;
  }
};

const linkedTo =
  (repository: string) =>
  (dir: string): void => {
    updated(dir, [own('p')]);
    removeDotGit(dir);
    symlinkSync(repository, path.join(dir, 'p/.git'));
  };

const READERS_OF_A_LINK: ReadonlyArray<DotGitCommand & { readonly answer: object }> = [
  {
    command: 'status',
    args: ['status', '--porcelain'],
    call: async (ctx: Context) => ({ clean: (await status(ctx)).clean }),
    answer: { clean: true },
  },
  {
    command: 'add',
    args: ['add', '--', 'p'],
    call: async (ctx: Context) => ({ modified: (await addPaths(ctx, ['p'])).modified }),
    answer: { modified: [] },
  },
];

describe.skipIf(!GIT_AVAILABLE || !POSIX)('a .git link the host follows', () => {
  describe('Given a clean submodule whose .git links to a repository of a real path too long', () => {
    let repository: string;

    beforeAll(() => {
      repository = buildDeepRepository();
    });

    afterAll(flattenDeepPlace);

    describe.each(READERS_OF_A_LINK)('When $command runs', ({ args, call, answer }) => {
      it(
        'Then both tools answer and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(linkedTo(repository), args, call);

          // Assert
          expect(result.git.exitCodes).toEqual([0]);
          expect(result.ours.attempts).toEqual([{ result: answer }]);
          expect(result.ours.state).toEqual(result.git.state);
          expect(result.git.state.status).toEqual({ exitCode: 0, stdout: '' });
        },
        ROW_TIMEOUT,
      );
    });
  });
});
