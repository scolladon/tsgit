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
import { appendFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type MvOptions, mv } from '../../src/application/commands/mv.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { write } from './rebase-patch-fixtures.js';
import {
  removeSites,
  runBoth,
  type Sub,
  spawnGit,
  theirs,
  updated,
} from './submodule-gitfile-fixtures.js';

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
  (...steps: ReadonlyArray<Seed>): Seed =>
  (dir) => {
    superproject(dir);
    for (const step of steps) step(dir);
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

const editedGitmodules: Seed = (dir) => appendFileSync(path.join(dir, '.gitmodules'), '# x\n');

const gitfileReading =
  (at: string, text: string): Seed =>
  (dir) =>
    writeFileSync(path.join(dir, at, '.git'), text);

const leadingNowhere = (at: string): Seed => gitfileReading(at, 'gitdir: nowhere\n');

const gitmodulesAsALink: Seed = (dir) => {
  rmSync(path.join(dir, '.gitmodules'));
  symlinkSync('a', path.join(dir, '.gitmodules'));
};

const gitmodulesIntentToAdd: Seed = (dir) => {
  theirs(dir, 'rm', '-q', '--cached', '.gitmodules');
  theirs(dir, 'add', '-N', '.gitmodules');
};

/** The three stages of a conflicted gitlink, as a stopped merge leaves them. */
const unmerged =
  (at: string): Seed =>
  (dir) => {
    const id = theirs(dir, 'rev-parse', `:${at}`).trim();
    const stages = [1, 2, 3].map((stage) => `160000 ${id} ${stage}\t${at}\n`).join('');
    runGit(['-C', dir, 'update-index', '--index-info'], {
      input: `0 ${'0'.repeat(id.length)}\t${at}\n${stages}`,
    });
  };

/** `d` holds a file and one submodule, so moving `d` without it follows no submodule. */
const oneSubmoduleInADirectory: Seed = (dir) => {
  updated(dir, [own('d/s1')]);
  write(dir, 'd/f', 'f\n');
  theirs(dir, 'add', 'd/f');
  theirs(dir, 'commit', '-q', '-m', 'files');
  unmerged('d/s1')(dir);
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

interface Refusal {
  readonly answer: object;
  readonly stderr: string;
}

interface RefusedRow extends Omit<Row, 'exit' | 'answer'>, Refusal {}

const stageFirst: Refusal = {
  answer: { error: { code: 'GITMODULES_NOT_STAGED' } },
  stderr: 'fatal: Please stage your changes to .gitmodules or stash them to proceed',
};

/** git's line for a refused pair, rebuilt from the fields tsgit answers. */
const ofPair = (words: string, code: string, source: string, destination: string): Refusal => ({
  answer: refused(code, source, destination),
  stderr: `fatal: ${words}, source=${source}, destination=${destination}`,
});

const badSource = (source: string, destination: string): Refusal =>
  ofPair('bad source', 'MV_BAD_SOURCE', source, destination);

const taken = (source: string, destination: string): Refusal =>
  ofPair('destination already exists', 'MV_DESTINATION_EXISTS', source, destination);

const leadsNowhere = (at: string): Refusal => ({
  answer: { error: { code: 'GITFILE_NOT_A_REPOSITORY', path: at } },
  stderr: `fatal: gitfile does not point to a valid repository: ${at}`,
});

const malformed = (at: string): Refusal => ({
  answer: { error: { code: 'NOT_A_REPOSITORY', path: at } },
  stderr: `fatal: invalid gitfile format: ${at}`,
});

const refuses = (rows: ReadonlyArray<RefusedRow>): void => {
  describe.each(rows)('Given $given', ({ seed, args, call, answer, stderr }) => {
    describe('When mv refuses it', () => {
      it(
        'Then both tools refuse alike and move nothing',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([FATAL]);
          // A refusal changes nothing, so git says it again.
          expect(spawnGit(git.dir, args).stderr).toContain(stderr);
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

  refuses([
    {
      given: 'an edited .gitmodules and a named submodule (row D1)',
      seed: then(editedGitmodules),
      ...moving([], ['sub'], 'sub2'),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules and a submodule inside a directory (row D1, member)',
      seed: then(editedGitmodules),
      ...moving([], ['d'], 'e'),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules under skipErrors (row D1, -k)',
      seed: then(editedGitmodules),
      ...moving(['-k'], ['a', 'sub'], 'keep', { skipErrors: true }),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules under force (row D1, -f)',
      seed: then(editedGitmodules),
      ...moving(['-f'], ['sub'], 'sub2', { force: true }),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules and a dry run (row D1, -n)',
      seed: then(editedGitmodules),
      ...dryRun('sub', 'sub2'),
      ...stageFirst,
    },
    {
      given: 'a link standing where .gitmodules is tracked (row T2)',
      seed: then(gitmodulesAsALink),
      ...moving([], ['sub'], 'sub2'),
      ...stageFirst,
    },
    {
      given: 'a .gitmodules only intended to be added (row T3)',
      seed: then(gitmodulesIntentToAdd),
      ...moving([], ['sub'], 'sub2'),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules and an absent submodule (row E4, bad source)',
      seed: then(editedGitmodules, without('sub')),
      ...moving([], ['sub'], 'sub2'),
      ...badSource('sub', 'sub2'),
    },
    {
      given: 'an edited .gitmodules and a move into itself (row E4)',
      seed: then(editedGitmodules),
      ...moving([], ['sub'], 'sub/x'),
      ...ofPair('can not move directory into itself', 'MV_INTO_SELF', 'sub', 'sub/x'),
    },
    {
      given: 'an edited .gitmodules and a taken target (row E4)',
      seed: then(editedGitmodules),
      ...moving([], ['sub'], 'a'),
      ...taken('sub', 'a'),
    },
    {
      given: 'an edited .gitmodules and a target whose parent is missing (row E4)',
      seed: then(editedGitmodules),
      ...moving([], ['sub'], 'zz/y'),
      ...stageFirst,
    },
    {
      given: 'a .git file that names nothing (row G4)',
      seed: then(leadingNowhere('sub')),
      ...moving([], ['sub'], 'sub2'),
      ...leadsNowhere('sub/.git'),
    },
    {
      given: 'a .git file that names nothing inside a directory (row G4, member)',
      seed: then(leadingNowhere('d/s1')),
      ...moving([], ['d'], 'e'),
      ...leadsNowhere('d/s1/.git'),
    },
    {
      given: 'a .git file that names nothing under skipErrors (row G4, -k)',
      seed: then(leadingNowhere('sub')),
      ...moving(['-k'], ['sub'], 'sub2', { skipErrors: true }),
      ...leadsNowhere('sub/.git'),
    },
    {
      given: 'a malformed .git file (row G4)',
      seed: then(gitfileReading('sub', 'junk\n')),
      ...moving([], ['sub'], 'sub2'),
      ...malformed('sub/.git'),
    },
    {
      given: 'a malformed .git file inside a directory (row G4, member, -k)',
      seed: then(gitfileReading('d/s1', 'junk\n')),
      ...moving(['-k'], ['d'], 'e', { skipErrors: true }),
      ...malformed('d/s1/.git'),
    },
    {
      given: 'an unmerged gitlink (row M1)',
      seed: then(unmerged('sub')),
      ...moving([], ['sub'], 'sub2'),
      answer: refused('MV_SOURCE_CONFLICTED', 'sub', 'sub2'),
      stderr: 'fatal: source directory is empty, source=sub, destination=sub2',
    },
    {
      given: 'an unmerged gitlink inside a directory (row M1, member)',
      seed: oneSubmoduleInADirectory,
      ...moving([], ['d'], 'e'),
      answer: refused('MV_SOURCE_CONFLICTED', 'd/s1', 'e/s1'),
      stderr: 'fatal: source directory is empty, source=d/s1, destination=e/s1',
    },
    {
      given: 'a broken .git file named before an absent source (row O)',
      seed: then(leadingNowhere('sub')),
      ...moving([], ['sub', 'nosuch'], 'keep'),
      ...leadsNowhere('sub/.git'),
    },
    {
      given: 'a broken .git file named after an absent source (row O)',
      seed: then(leadingNowhere('sub')),
      ...moving([], ['nosuch', 'sub'], 'keep'),
      ...badSource('nosuch', 'keep/nosuch'),
    },
    {
      given: 'a broken .git file before an absent source, skipErrors (row O, -k)',
      seed: then(leadingNowhere('sub')),
      ...moving(['-k'], ['sub', 'nosuch'], 'keep', { skipErrors: true }),
      ...leadsNowhere('sub/.git'),
    },
    {
      given: 'a broken .git file after an absent source, skipErrors (row O, -k)',
      seed: then(leadingNowhere('sub')),
      ...moving(['-k'], ['nosuch', 'sub'], 'keep', { skipErrors: true }),
      ...leadsNowhere('sub/.git'),
    },
    {
      given: 'a broken .git file before an absent member (row O, member)',
      seed: then(leadingNowhere('d/s1'), without('d/s2')),
      ...moving([], ['d'], 'e'),
      ...leadsNowhere('d/s1/.git'),
    },
    {
      given: 'a broken .git file before an absent member, skipErrors (row O, -k)',
      seed: then(leadingNowhere('d/s1'), without('d/s2')),
      ...moving(['-k'], ['d'], 'e', { skipErrors: true }),
      ...leadsNowhere('d/s1/.git'),
    },
    {
      given: 'a broken .git file after an absent member (row O, member)',
      seed: then(without('d/s1'), leadingNowhere('d/s2')),
      ...moving([], ['d'], 'e'),
      ...badSource('d/s1', 'e/s1'),
    },
    {
      given: 'a broken .git file after an absent member, skipErrors (row O, -k)',
      seed: then(without('d/s1'), leadingNowhere('d/s2')),
      ...moving(['-k'], ['d'], 'e', { skipErrors: true }),
      ...leadsNowhere('d/s2/.git'),
    },
    {
      given: 'an edited .gitmodules before an absent source (row O)',
      seed: then(editedGitmodules),
      ...moving([], ['sub', 'nosuch'], 'keep'),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules after an absent source (row O)',
      seed: then(editedGitmodules),
      ...moving([], ['nosuch', 'sub'], 'keep'),
      ...badSource('nosuch', 'keep/nosuch'),
    },
    {
      given: 'an edited .gitmodules before an absent source, skipErrors (row O, -k)',
      seed: then(editedGitmodules),
      ...moving(['-k'], ['sub', 'nosuch'], 'keep', { skipErrors: true }),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules after an absent source, skipErrors (row O, -k)',
      seed: then(editedGitmodules),
      ...moving(['-k'], ['nosuch', 'sub'], 'keep', { skipErrors: true }),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules and an absent later member (row O)',
      seed: then(editedGitmodules, without('d/s2')),
      ...moving([], ['d'], 'e'),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules and an absent later member, skipErrors (row O, -k)',
      seed: then(editedGitmodules, without('d/s2')),
      ...moving(['-k'], ['d'], 'e', { skipErrors: true }),
      ...stageFirst,
    },
    {
      given: 'an edited .gitmodules and an absent earlier member (row O)',
      seed: then(editedGitmodules, without('d/s1')),
      ...moving([], ['d'], 'e'),
      ...badSource('d/s1', 'e/s1'),
    },
    {
      given: 'an edited .gitmodules and an absent earlier member, skipErrors (row O, -k)',
      seed: then(editedGitmodules, without('d/s1')),
      ...moving(['-k'], ['d'], 'e', { skipErrors: true }),
      ...stageFirst,
    },
  ]);

  agree('mv skips or passes over an unmerged gitlink', [
    {
      given: 'an unmerged gitlink under skipErrors (row M1, -k)',
      seed: then(unmerged('sub')),
      ...moving(['-k'], ['sub'], 'sub2', { skipErrors: true }),
      exit: DONE,
      answer: answered([], [['sub', 'conflicted']]),
    },
    {
      given: 'an unmerged gitlink inside a directory under skipErrors (row M1, -k)',
      seed: oneSubmoduleInADirectory,
      ...moving(['-k'], ['d'], 'e', { skipErrors: true }),
      exit: DONE,
      answer: answered([['d/f', 'e/f']], [['d/s1', 'conflicted']]),
    },
  ]);

  describe('Given the index is locked (row H3)', () => {
    describe('When mv names a submodule', () => {
      it(
        'Then both tools refuse and move nothing',
        async () => {
          // Arrange
          const sut = runBoth;
          const locked = then((dir) => write(dir, '.git/index.lock', ''));
          const { args, call } = moving([], ['sub'], 'sub2');

          // Act
          const result = await sut(locked, args, call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([FATAL]);
          expect(spawnGit(git.dir, args).stderr).toContain("index.lock': File exists.");
          expect(ours.attempts).toEqual([
            { error: expect.objectContaining({ code: 'RESOURCE_LOCKED' }) },
          ]);
          expect(ours.state).toEqual(git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
