/**
 * Cross-tool interop — `mv` of a submodule. One seed, the same move run by `git mv`
 * and by tsgit, the same answer and the same state left: index, `status`, work tree
 * with every `.git` file, and both configs.
 *
 * @proves
 *   surface:        mv
 *   bucket:         cross-tool-interop
 *   unique:         what a move of a submodule refuses, skips and answers, as canonical git mv
 *   interopSurface: mv
 */
import { rmSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type MvOptions, mv } from '../../src/application/commands/mv.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { write } from './rebase-patch-fixtures.js';
import { removeSites, runBoth, type Sub, theirs, updated } from './submodule-gitfile-fixtures.js';

const ROW_TIMEOUT = 60_000;
const DONE = 0;
const FATAL = 128;

type Seed = (dir: string) => void;

interface Row {
  readonly given: string;
  readonly seed: Seed;
  readonly args: ReadonlyArray<string>;
  readonly call: (ctx: Context) => Promise<unknown>;
  readonly exit: number;
  readonly answer: object;
}

const own = (name: string): Sub => ({ name, path: name });
const SUBMODULES: ReadonlyArray<Sub> = [
  own('sub'),
  own('d/s1'),
  own('d/s2'),
  { name: 'other', path: 'nm' },
];
const FILES = ['a', 'd/f', 'keep/x', 'keep/deep/y'];

/** Files beside and inside directories that hold submodules, all of them absorbed. */
const superproject: Seed = (dir) => {
  updated(dir, SUBMODULES);
  for (const file of FILES) write(dir, file, `${file}\n`);
  theirs(dir, 'add', ...FILES);
  theirs(dir, 'commit', '-q', '-m', 'files');
};

const then =
  (step: Seed): Seed =>
  (dir) => {
    superproject(dir);
    step(dir);
  };

const without =
  (at: string): Seed =>
  (dir) =>
    rmSync(path.join(dir, at), { recursive: true });

const fileInPlaceOf =
  (at: string): Seed =>
  (dir) => {
    without(at)(dir);
    write(dir, at, 'file\n');
  };

const linkInPlaceOf =
  (at: string): Seed =>
  (dir) => {
    without(at)(dir);
    symlinkSync('keep', path.join(dir, at));
  };

/** `p` holds one submodule and nothing else; `lk` is a link to a directory. */
const onlyASubmoduleBesideALink: Seed = (dir) => {
  updated(dir, [own('p/s')]);
  write(dir, 'real/r', 'r\n');
  symlinkSync('real', path.join(dir, 'lk'));
};

const moving = (
  args: ReadonlyArray<string>,
  sources: ReadonlyArray<string>,
  destination: string,
  options: MvOptions = {},
): Pick<Row, 'args' | 'call'> => ({
  args: ['mv', ...args, ...sources, destination],
  call: (ctx) => mv(ctx, sources, destination, options),
});

const dryRun = (source: string, destination: string): Pick<Row, 'args' | 'call'> =>
  moving(['-n'], [source], destination, { dryRun: true });

const answered = (
  moved: ReadonlyArray<readonly [string, string]>,
  skipped: ReadonlyArray<readonly [string, string]> = [],
): object => ({
  result: {
    moved: moved.map(([from, to]) => ({ from, to })),
    skipped: skipped.map(([source, reason]) => ({ source, reason })),
  },
});

const refused = (code: string, source: string, destination: string): object => ({
  error: { code, source, destination },
});

const agree = (when: string, rows: ReadonlyArray<Row>): void => {
  describe.each(rows)('Given $given', ({ seed, args, call, exit, answer }) => {
    describe(`When ${when}`, () => {
      it(
        'Then both tools answer alike and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([exit]);
          expect(ours.attempts).toEqual([answer]);
          expect(ours.state).toEqual(git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
};

afterAll(removeSites);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('mv of a submodule interop', () => {
  agree('mv only reports its plan', [
    {
      given: 'a submodule and a new name (row W5, -n)',
      seed: superproject,
      ...dryRun('sub', 'sub2'),
      exit: DONE,
      answer: answered([['sub', 'sub2']]),
    },
    {
      given: 'a submodule and a target whose parent is missing (row F6, -n)',
      seed: superproject,
      ...dryRun('sub', 'zz/y'),
      exit: DONE,
      answer: answered([['sub', 'zz/y']]),
    },
    {
      given: 'a directory that holds only a submodule and a target beyond a link (row W5)',
      seed: onlyASubmoduleBesideALink,
      ...dryRun('p', 'lk/p'),
      exit: DONE,
      answer: answered([['p/s', 'lk/p/s']]),
    },
  ]);

  agree('mv meets a target that is taken', [
    {
      given: 'a tracked file at the target (row E2)',
      seed: superproject,
      ...moving([], ['sub'], 'a'),
      exit: FATAL,
      answer: refused('MV_DESTINATION_EXISTS', 'sub', 'a'),
    },
    {
      given: 'a tracked file at the target and force (row E2, -f)',
      seed: superproject,
      ...moving(['-f'], ['sub'], 'a', { force: true }),
      exit: FATAL,
      answer: refused('MV_DESTINATION_EXISTS', 'sub', 'a'),
    },
    {
      given: 'a tracked file at the target and skipErrors (row E2, -k)',
      seed: superproject,
      ...moving(['-k'], ['sub'], 'a', { skipErrors: true }),
      exit: DONE,
      answer: answered([], [['sub', 'destination-exists']]),
    },
    {
      given: 'a directory that already holds the name (row E2)',
      seed: then((dir) => write(dir, 'keep/sub/z', 'z\n')),
      ...moving([], ['sub'], 'keep'),
      exit: FATAL,
      answer: refused('MV_DESTINATION_EXISTS', 'sub', 'keep/sub'),
    },
  ]);

  agree('mv refuses the source', [
    {
      given: 'a submodule moved into itself (row F0)',
      seed: superproject,
      ...moving([], ['sub'], 'sub/x'),
      exit: FATAL,
      answer: refused('MV_INTO_SELF', 'sub', 'sub/x'),
    },
    {
      given: 'a submodule without its directory (row B2)',
      seed: then(without('sub')),
      ...moving([], ['sub'], 'sub2'),
      exit: FATAL,
      answer: refused('MV_BAD_SOURCE', 'sub', 'sub2'),
    },
    {
      given: 'a directory holding a submodule without its directory (row B2d)',
      seed: then(without('d/s1')),
      ...moving([], ['d'], 'e'),
      exit: FATAL,
      answer: refused('MV_BAD_SOURCE', 'd/s1', 'e/s1'),
    },
    {
      given: 'a submodule without its directory under skipErrors (row B2d, -k -n)',
      seed: then(without('d/s1')),
      ...moving(['-k', '-n'], ['d'], 'e', { skipErrors: true, dryRun: true }),
      exit: DONE,
      answer: answered(
        [
          ['d/f', 'e/f'],
          ['d/s2', 'e/s2'],
        ],
        [['d/s1', 'bad-source']],
      ),
    },
    {
      given: 'a source outside the repository (row F3)',
      seed: superproject,
      ...moving([], ['../x'], 'y'),
      exit: FATAL,
      answer: { error: { code: 'PATHSPEC_OUTSIDE_REPO', path: '../x' } },
    },
    {
      given: 'a file of a submodule (row F4)',
      seed: superproject,
      ...moving([], ['sub/a'], 'x'),
      exit: FATAL,
      answer: refused('MV_SOURCE_NOT_TRACKED', 'sub/a', 'x'),
    },
  ]);

  agree('mv renames what stands at the gitlink', [
    {
      given: 'a file where the submodule was (row G3, file)',
      seed: then(fileInPlaceOf('sub')),
      ...moving([], ['sub'], 'sub2'),
      exit: DONE,
      answer: answered([['sub', 'sub2']]),
    },
    {
      given: 'a link where the submodule was (row G3, link)',
      seed: then(linkInPlaceOf('sub')),
      ...moving([], ['sub'], 'sub2'),
      exit: DONE,
      answer: answered([['sub', 'sub2']]),
    },
  ]);
});
