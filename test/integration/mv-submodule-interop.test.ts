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
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type MvOptions, mv } from '../../src/application/commands/mv.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { gitlink, write } from './rebase-patch-fixtures.js';
import {
  CLIMBING_POINTERS,
  embedded,
  FIRST,
  innerDotGits,
  type ModuleState,
  nestedEmbeddedIn,
  nestedIn,
  nestedWorktreeIn,
  outsideState,
  registered,
  removeSites,
  row,
  runBoth,
  type Sub,
  spawnGit,
  theirs,
  throughClimbingPointer,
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
  /** The directory of the site both tools run in, the superproject by default. */
  readonly at?: string;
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

const gitmodulesAsADirectory: Seed = (dir) => {
  rmSync(path.join(dir, '.gitmodules'));
  mkdirSync(path.join(dir, '.gitmodules'));
};

const gitmodulesIntentToAdd: Seed = (dir) => {
  theirs(dir, 'rm', '-q', '--cached', '.gitmodules');
  theirs(dir, 'add', '-N', '.gitmodules');
};

/** The three stages of a conflicted entry, a gitlink by default, as a stopped merge leaves them. */
const unmerged =
  (at: string, mode = '160000'): Seed =>
  (dir) => {
    const id = theirs(dir, 'rev-parse', `:${at}`).trim();
    const stages = [1, 2, 3].map((stage) => `${mode} ${id} ${stage}\t${at}\n`).join('');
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

/** `moving` through the facade, which finds the git directory of a linked worktree. */
const movingAsOpened = (
  sources: ReadonlyArray<string>,
  destination: string,
): Pick<Row, 'args' | 'call'> => ({
  args: ['mv', ...sources, destination],
  call: async (ctx) => {
    const repo = await openRepository({ cwd: ctx.layout.workDir as string });
    try {
      return await repo.mv(sources, destination);
    } finally {
      await repo.dispose();
    }
  },
});

const answered = (
  moved: ReadonlyArray<readonly [string, string]>,
  skipped: ReadonlyArray<readonly [string, string]> = [],
): object => ({
  result: {
    moved: moved.map(([from, to]) => ({ from, to })),
    skipped: skipped.map(([source, reason]) => ({ source, reason })),
  },
});

/** What git tells of the submodules and of the index flags, which the compared state does not hold. */
const readings = (dir: string): ReadonlyArray<object> =>
  [
    ['submodule', 'status', '--recursive'],
    ['ls-files', '-v'],
  ].map((args) => {
    const { exitCode, stdout } = spawnGit(dir, args);
    return { exitCode, stdout };
  });

const refused = (code: string, source: string, destination: string): object => ({
  error: { code, source, destination },
});

const agree = (when: string, rows: ReadonlyArray<Row>): void => {
  describe.each(rows)('Given $given', ({ seed, args, call, exit, answer, at }) => {
    describe(`When ${when}`, () => {
      it(
        'Then both tools answer alike and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call, { at });

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([exit]);
          expect(ours.attempts).toEqual([answer]);
          expect(ours.state).toEqual(git.state);
          expect(readings(ours.dir)).toEqual(readings(git.dir));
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

/**
 * git's words for a move it stops partway. The move cannot be run twice in one place, so a third
 * site is seeded for them.
 */
const wordsOfGit = (seed: Seed, args: ReadonlyArray<string>): string => {
  const site = mkdtempSync(path.join(os.tmpdir(), 'tsgit-mv-stopped-'));
  try {
    const dir = path.join(site, 'work');
    mkdirSync(dir);
    seed(dir);
    return spawnGit(dir, args).stderr;
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
};

const stops = (rows: ReadonlyArray<RefusedRow>): void => {
  describe.each(rows)('Given $given', ({ seed, args, call, answer, stderr }) => {
    describe('When mv stops partway', () => {
      it(
        'Then both tools refuse alike and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([FATAL]);
          expect(wordsOfGit(seed, args)).toContain(stderr);
          expect(ours.attempts).toEqual([answer]);
          expect(ours.state).toEqual(git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
};

/** A superproject whose submodule `sub` is registered and not checked out. */
const notCheckedOut =
  (...steps: ReadonlyArray<Seed>): Seed =>
  (dir) => {
    registered(dir, [own('sub')]);
    for (const step of steps) step(dir);
  };

const committed =
  (at: string, text: string): Seed =>
  (dir) => {
    write(dir, at, text);
    theirs(dir, 'add', at);
    theirs(dir, 'commit', '-q', '-m', at);
  };

const gitmodulesCommitted = (text: string): Seed => notCheckedOut(committed('.gitmodules', text));

const gitmodulesAt = (dir: string): string => path.join(dir, '.gitmodules');

const configured =
  (key: string, value: string): Seed =>
  (dir) =>
    theirs(dir, 'config', key, value);

const git =
  (...args: ReadonlyArray<string>): Seed =>
  (dir) =>
    theirs(dir, ...args);

const gitmodulesAbsent: Seed = (dir) => rmSync(gitmodulesAt(dir));
const gitmodulesUnrecorded = git('rm', '-q', '--cached', '.gitmodules');
const touched: Seed = (dir) => utimesSync(gitmodulesAt(dir), new Date(0), new Date(0));
const executable: Seed = (dir) => chmodSync(gitmodulesAt(dir), 0o755);
const excluded: Seed = (dir) =>
  appendFileSync(path.join(dir, '.git/info/exclude'), '.gitmodules\n');
const gitmodulesLocked: Seed = (dir) => write(dir, '.gitmodules.lock', '');

const gitmodulesLinkedUntracked: Seed = (dir) => {
  gitmodulesUnrecorded(dir);
  renameSync(gitmodulesAt(dir), path.join(dir, 'modules.conf'));
  symlinkSync('modules.conf', gitmodulesAt(dir));
};

const dotGitLinked: Seed = (dir) => {
  updated(dir, [own('sub')]);
  rmSync(path.join(dir, 'sub/.git'));
  symlinkSync('../.git/modules/sub', path.join(dir, 'sub/.git'));
};

const dotGitHoldingNoRepository: Seed = (dir) => {
  updated(dir, [own('sub')]);
  rmSync(path.join(dir, 'sub/.git'));
  write(dir, 'sub/.git/x', 'x\n');
};

const SECTION = row('sub', 'sub');
const crlf = (text: string): string => text.replaceAll('\n', '\r\n');
/** The CRLF file staged, so the index holds its LF blob beside the stat of the CRLF bytes. */
const underAutocrlfInput = notCheckedOut(
  configured('core.autocrlf', 'input'),
  (dir) => writeFileSync(gitmodulesAt(dir), crlf(SECTION)),
  git('add', '.gitmodules'),
);
const withKeep = committed('keep/x', 'x\n');

const movedToSub2: Pick<Row, 'args' | 'call' | 'exit' | 'answer'> = {
  ...moving([], ['sub'], 'sub2'),
  exit: DONE,
  answer: answered([['sub', 'sub2']]),
};

const stoppedAtSub2 = (answer: object, stderr: string) => ({
  ...moving([], ['sub'], 'sub2'),
  answer: { error: answer },
  stderr,
});

const newPathRow = (given: string, to: string): Row => ({
  given: `a new path holding ${given} (shape of the edit)`,
  seed: notCheckedOut(),
  ...moving([], ['sub'], to),
  exit: DONE,
  answer: answered([['sub', to]]),
});

const fileShapeRow = (given: string, text: string): Row => ({
  given: `${given} (shape of the edit)`,
  seed: gitmodulesCommitted(text),
  ...movedToSub2,
});

const inModule = (dir: string): string => path.join(dir, '.git/modules/sub/config');

/** `sub` and `x/sub`: two submodules with one name to take in a third directory. */
const twoNamedSub: Seed = (dir) => {
  updated(dir, [own('sub'), own('x/sub')]);
  write(dir, 'keep/x', 'x\n');
  theirs(dir, 'add', 'keep/x');
  theirs(dir, 'commit', '-q', '-m', 'files');
};

/** The file `x/d/s` and the submodule `y/d/s`, both bound for `e/d/s`. */
const fileThenSubmodule: Seed = (dir) => {
  updated(dir, [own('y/d/s')]);
  committed('x/d/s', 's\n')(dir);
  mkdirSync(path.join(dir, 'e'));
};

const linkToADirectory: Seed = (dir) => symlinkSync('keep', path.join(dir, 'lk'));

/** `.git` is a link to a pointer file beside it, so the link and the file move together. */
const dotGitLinkedToAPointer: Seed = (dir) => {
  renameSync(path.join(dir, 'sub/.git'), path.join(dir, 'sub/ptr'));
  symlinkSync('ptr', path.join(dir, 'sub/.git'));
};

const POINTER_OUTSIDE = 'gitdir: ../.git/../.git/modules/sub\n';

/** The pointer file moved beside the superproject, spelled as git does not write it. */
const dotGitLinkedOutside: Seed = (dir) => {
  const outside = path.join(path.dirname(dir), 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'ptr'), POINTER_OUTSIDE);
  rmSync(path.join(dir, 'sub/.git'));
  symlinkSync('../../outside/ptr', path.join(dir, 'sub/.git'));
};

const absolutePointers: Seed = (dir) => {
  gitfileReading('sub', `gitdir: ${dir}/.git/modules/sub\n`)(dir);
  theirs(dir, 'config', '--file', inModule(dir), 'core.worktree', `${dir}/sub`);
};

const worktreeUnset: Seed = (dir) =>
  theirs(dir, 'config', '--file', inModule(dir), '--unset', 'core.worktree');

const worktreeElsewhere: Seed = (dir) =>
  theirs(dir, 'config', '--file', inModule(dir), 'core.worktree', '../../../keep');

const worktreeTwice: Seed = (dir) => appendFileSync(inModule(dir), '[core]\n\tworktree = x\n');

/** The repository of `sub` moved beside the superproject, its `.git` file naming it there. */
const repositoryOutside: Seed = (dir) => {
  superproject(dir);
  const outside = path.join(path.dirname(dir), 'outside');
  mkdirSync(outside);
  renameSync(path.join(dir, '.git/modules/sub'), path.join(outside, '.git'));
  theirs(
    dir,
    'config',
    '--file',
    path.join(outside, '.git/config'),
    'core.worktree',
    '../../work/sub',
  );
  gitfileReading('sub', 'gitdir: ../../outside/.git\n')(dir);
};

/** The repository of `sub` kept in a directory `own` of its checkout, the `.git` file naming it. */
const repositoryInsideCheckout =
  (pointer: (dir: string) => string): Seed =>
  (dir) => {
    superproject(dir);
    renameSync(path.join(dir, '.git/modules/sub'), path.join(dir, 'sub/own'));
    theirs(dir, 'config', '--file', path.join(dir, 'sub/own/config'), 'core.worktree', '..');
    gitfileReading('sub', `gitdir: ${pointer(dir)}\n`)(dir);
  };

/** Two sites seeded apart hold two indexes of `sub`: an index records the stat of its files. */
const withoutOwnIndex = (state: ModuleState): ModuleState => ({
  ...state,
  workTree: state.workTree.filter((entry) => !entry.startsWith('sub2/own/index ')),
});

/** One relative path, its mode while the move runs and the mode it gets back. */
interface Sealed {
  readonly at: string;
  readonly mode: number;
  readonly restored: number;
  /** Where the path is once the move has run, when the move takes it along. */
  readonly leftAt?: string;
}

/** git's move with `sealed` in force, its exit code answered after the mode is restored. */
const gitUnder = (
  { at, mode, restored, leftAt = at }: Sealed,
  move: string,
): ReadonlyArray<string> => [
  '-c',
  `alias.sealed=!chmod ${mode.toString(8)} ${at}; git ${move}; code=$?; chmod ${restored.toString(8)} ${leftAt}; exit $code`,
  'sealed',
];

const callUnder =
  ({ at, mode, restored, leftAt = at }: Sealed, call: Row['call']): Row['call'] =>
  async (ctx) => {
    const dir = ctx.layout.workDir as string;
    chmodSync(path.join(dir, at), mode);
    try {
      return await call(ctx);
    } finally {
      const left = existsSync(path.join(dir, leftAt)) ? leftAt : at;
      chmodSync(path.join(dir, left), restored);
    }
  };

const under = (sealed: Sealed, move: Pick<Row, 'args' | 'call'>): Pick<Row, 'args' | 'call'> => ({
  args: gitUnder(sealed, move.args.join(' ')),
  call: callUnder(sealed, move.call),
});

const movingUnder = (
  sealed: Sealed,
  args: ReadonlyArray<string>,
  destination: string,
  options: MvOptions = {},
): Pick<Row, 'args' | 'call'> => under(sealed, moving(args, ['sub'], destination, options));

const UNREADABLE_CONFIG: Sealed = {
  at: '.git/modules/sub/config',
  mode: 0o000,
  restored: 0o644,
};
const READ_ONLY_GITFILE: Sealed = {
  at: 'sub/.git',
  mode: 0o444,
  restored: 0o644,
  leftAt: 'sub2/.git',
};
const READ_ONLY_PARENT: Sealed = { at: 'keep/deep', mode: 0o555, restored: 0o755 };
const READ_ONLY_KEEP: Sealed = { at: 'keep', mode: 0o555, restored: 0o755 };

const UNRECORDED_WORKTREE = "fatal: could not set 'core.worktree' to '../../../sub2'";

const configLockedOf = (name: string) => ({
  error: expect.objectContaining({
    code: 'RESOURCE_LOCKED',
    resource: 'config',
    path: expect.stringContaining(`.git/modules/${name}/config.lock`),
  }),
});
const configLocked = configLockedOf('sub');

const lockedModule =
  (name: string): Seed =>
  (dir) => {
    configured('core.configLockTimeout', '0')(dir);
    write(dir, `.git/modules/${name}/config.lock`, '');
  };

/** `superproject` again in a linked worktree beside it, its submodules checked out there. */
const linkedWorktree: Seed = (dir) => {
  superproject(dir);
  theirs(dir, 'worktree', 'add', '-q', '../wt');
  const worktree = path.join(dir, '../wt');
  theirs(worktree, 'submodule', '-q', 'update', '--init');
  write(worktree, 'e/z', 'z\n');
};

const nested: Seed = (dir) => nestedIn(dir, { path: 'nest' });

const nestedThen =
  (...steps: ReadonlyArray<Seed>): Seed =>
  (dir) => {
    nested(dir);
    for (const step of steps) step(dir);
  };

/** Three levels, `p/nest` holding `inner` holding `inner`, beside a directory to move them into. */
const threeLevels: Seed = (dir) => {
  nestedIn(dir, { path: 'p/nest', depth: 2 });
  committed('keep/x', 'x\n')(dir);
};

const INNER_MODULE = 'nest/modules/inner';

const inNest =
  (...args: ReadonlyArray<string>): Seed =>
  (dir) =>
    theirs(path.join(dir, 'nest'), ...args);

/** `inner` active, its repository never cloned. */
const innerNeverCloned: Seed = (dir) => {
  nestedIn(dir, { path: 'nest' });
  rmSync(path.join(dir, 'nest/inner'), { recursive: true });
  mkdirSync(path.join(dir, 'nest/inner'));
  rmSync(path.join(dir, '.git/modules', INNER_MODULE), { recursive: true });
};

/** The repository of `inner` moved into its own `.git` directory. */
const innerEmbedded: Seed = (dir) => {
  const dotGit = path.join(dir, 'nest/inner/.git');
  rmSync(dotGit);
  renameSync(path.join(dir, '.git/modules', INNER_MODULE), dotGit);
  theirs(dir, 'config', '--file', path.join(dotGit, 'config'), '--unset', 'core.worktree');
};

/** `inner` moved beside the superproject, a link left in its place. */
const innerLeadingOut: Seed = (dir) => {
  renameSync(path.join(dir, 'nest/inner'), path.join(path.dirname(dir), 'outside'));
  symlinkSync('../../outside', path.join(dir, 'nest/inner'));
};

/**
 * `nest` holds `x` at `p` and `x/y` at `q`, the repository of the second inside that of the first.
 * git makes no such layout: `x/y` is cloned under another name, then renamed.
 */
const moduleInsideAnother: Seed = (dir) => {
  updated(dir, [own('nest')]);
  const nest = path.join(dir, 'nest');
  write(nest, '.gitmodules', row('x', 'p') + row('z', 'q'));
  theirs(nest, 'add', '.gitmodules');
  for (const at of ['p', 'q']) gitlink(nest, at, FIRST);
  theirs(nest, 'commit', '-q', '-m', 'nested');
  theirs(nest, 'submodule', '-q', 'update', '--init');
  const renamed = ['--rename-section', 'submodule.z', 'submodule.x/y'];
  theirs(nest, 'config', '--file', '.gitmodules', ...renamed);
  theirs(nest, 'config', ...renamed);
  const modules = path.join(dir, '.git/modules/nest/modules');
  renameSync(path.join(modules, 'z'), path.join(modules, 'x/y'));
  write(nest, 'q/.git', 'gitdir: ../../.git/modules/nest/modules/x/y\n');
  const config = path.join(modules, 'x/y/config');
  theirs(dir, 'config', '--file', config, 'core.worktree', '../../../../../../nest/q');
};

const VICTIM = '../outside/.git';

/** A repository outside with the commits of `nest`, `inner` not active in its config. */
const victimBeside: Seed = (dir) => {
  const victim = path.join(dir, VICTIM);
  cpSync(path.join(dir, '.git/modules/nest'), victim, { recursive: true });
  rmSync(path.join(victim, 'modules'), { recursive: true });
  theirs(dir, 'config', '--file', path.join(victim, 'config'), '--unset', 'core.worktree');
  theirs(
    dir,
    'config',
    '--file',
    path.join(victim, 'config'),
    '--remove-section',
    'submodule.inner',
  );
};

/** `nest` with a `commondir` that names a repository outside, `spoil` run once it is there. */
const sharingOutside = (...spoil: ReadonlyArray<Seed>): Seed =>
  nestedThen(
    victimBeside,
    (dir) => write(dir, '.git/modules/nest/commondir', '../../../../outside/.git\n'),
    ...spoil,
  );

const linkedToVictim =
  (at: string, inside: string): Seed =>
  (dir) => {
    const place = path.join(dir, at);
    rmSync(place, { recursive: true });
    symlinkSync(path.relative(path.dirname(place), path.join(dir, VICTIM, inside)), place);
  };

/** Makes `inner` active where git reads it: in the config `commondir` leads to. */
const activeInVictim: Seed = (dir) =>
  theirs(dir, 'config', '--file', path.join(dir, VICTIM, 'config'), 'submodule.inner.url', 'x');

const victimState = (dir: string): ReadonlyArray<string> => outsideState(path.join(dir, VICTIM));

const movingNest = moving([], ['nest'], 'nest2');

const nestMoved = { ...movingNest, exit: DONE, answer: answered([['nest', 'nest2']]) };

const stoppedAtNest2 = (answer: object, stderr: string) => ({
  ...movingNest,
  answer: { error: answer },
  stderr,
});

const UNREADABLE_NEST_INDEX: Sealed = {
  at: '.git/modules/nest/index',
  mode: 0o000,
  restored: 0o644,
};

const directoryMoved = (to: string): ReadonlyArray<readonly [string, string]> => [
  ['d/f', `${to}/f`],
  ['d/s1', `${to}/s1`],
  ['d/s2', `${to}/s2`],
];

const denied = expect.objectContaining({ code: 'PERMISSION_DENIED' });

const movedTo = (to: string, seed: Seed, given: string): Row => ({
  given,
  seed,
  ...moving([], ['sub'], to),
  exit: DONE,
  answer: answered([['sub', to]]),
});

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
      given: 'a file, then a submodule of that name, bound for one target (row U2, -n)',
      seed: fileThenSubmodule,
      ...moving(['-n'], ['x/d', 'y/d'], 'e', { dryRun: true }),
      exit: DONE,
      answer: answered([
        ['x/d/s', 'e/d/s'],
        ['y/d/s', 'e/d/s'],
      ]),
    },
    {
      given: 'a directory that holds only a submodule and a target beyond a link (row W5)',
      seed: onlyASubmoduleBesideALink,
      ...dryRun('p', 'lk/p'),
      exit: DONE,
      answer: answered([['p/s', 'lk/p/s']]),
    },
  ]);

  agree('mv skips a target that is taken', [
    {
      given: 'a tracked file at the target and skipErrors (row E2, -k)',
      seed: superproject,
      ...moving(['-k'], ['sub'], 'a', { skipErrors: true }),
      exit: DONE,
      answer: answered([], [['sub', 'destination-exists']]),
    },
  ]);

  agree('mv skips the source', [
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
      given: 'a tracked file at the target (row E2)',
      seed: superproject,
      ...moving([], ['sub'], 'a'),
      ...taken('sub', 'a'),
    },
    {
      given: 'a tracked file at the target and force (row E2, -f)',
      seed: superproject,
      ...moving(['-f'], ['sub'], 'a', { force: true }),
      ...taken('sub', 'a'),
    },
    {
      given: 'a directory that already holds the name (row E2)',
      seed: then((dir) => write(dir, 'keep/sub/z', 'z\n')),
      ...moving([], ['sub'], 'keep'),
      ...taken('sub', 'keep/sub'),
    },
    {
      given: 'a submodule moved into itself (row F0)',
      seed: superproject,
      ...moving([], ['sub'], 'sub/x'),
      ...ofPair('can not move directory into itself', 'MV_INTO_SELF', 'sub', 'sub/x'),
    },
    {
      given: 'a submodule without its directory (row B2)',
      seed: then(without('sub')),
      ...moving([], ['sub'], 'sub2'),
      ...badSource('sub', 'sub2'),
    },
    {
      given: 'a directory holding a submodule without its directory (row B2d)',
      seed: then(without('d/s1')),
      ...moving([], ['d'], 'e'),
      ...badSource('d/s1', 'e/s1'),
    },
    {
      given: 'a source outside the repository (row F3)',
      seed: superproject,
      ...moving([], ['../x'], 'y'),
      answer: { error: { code: 'PATHSPEC_OUTSIDE_REPO', path: '../x' } },
      stderr: "fatal: '../x' is outside repository",
    },
    {
      given: 'a file of a submodule (row F4)',
      seed: superproject,
      ...moving([], ['sub/a'], 'x'),
      ...ofPair('not under version control', 'MV_SOURCE_NOT_TRACKED', 'sub/a', 'x'),
    },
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
      given: 'an empty directory standing where .gitmodules is tracked (row T2, directory)',
      seed: then(gitmodulesAsADirectory),
      ...moving([], ['sub'], 'sub2'),
      ...stageFirst,
    },
    {
      given: 'a filled directory in place of .gitmodules, a member moved (row T2, member)',
      seed: then(gitmodulesAsADirectory, (dir) => write(dir, '.gitmodules/f', 'f\n')),
      ...moving([], ['d'], 'e'),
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

  agree('mv moves a submodule and settles its .gitmodules', [
    { given: 'a submodule not checked out (row B1)', seed: notCheckedOut(), ...movedToSub2 },
    { given: 'a .git link to the module directory (row R3)', seed: dotGitLinked, ...movedToSub2 },
    { given: 'a touched .gitmodules (row D1t)', seed: notCheckedOut(touched), ...movedToSub2 },
    {
      given: 'a .gitmodules made executable (row D1t, mode)',
      seed: notCheckedOut(executable),
      ...movedToSub2,
    },
    {
      given: 'a .gitmodules made executable under core.fileMode=false (row D1t)',
      seed: notCheckedOut(configured('core.fileMode', 'false'), executable),
      ...movedToSub2,
    },
    {
      given: 'an untracked .gitmodules (row D3)',
      seed: notCheckedOut(gitmodulesUnrecorded),
      ...movedToSub2,
    },
    {
      given: 'an untracked and ignored .gitmodules (row D3, ignored)',
      seed: notCheckedOut(gitmodulesUnrecorded, excluded),
      ...movedToSub2,
    },
    {
      given: 'a recorded .gitmodules absent from disk (row B4)',
      seed: notCheckedOut(gitmodulesAbsent),
      ...movedToSub2,
    },
    {
      given: 'no .gitmodules at all (row B4, unrecorded)',
      seed: notCheckedOut(gitmodulesUnrecorded, gitmodulesAbsent),
      ...movedToSub2,
    },
    {
      given: 'no section for the path (row B3)',
      seed: gitmodulesCommitted(row('other', 'elsewhere')),
      ...movedToSub2,
    },
    {
      given: 'a skip-worktree .gitmodules absent from disk (row Q1)',
      seed: notCheckedOut(git('update-index', '--skip-worktree', '.gitmodules'), gitmodulesAbsent),
      ...movedToSub2,
    },
    {
      given: 'an edited skip-worktree .gitmodules (row Q2)',
      seed: notCheckedOut(git('update-index', '--skip-worktree', '.gitmodules'), editedGitmodules),
      ...movedToSub2,
    },
    {
      given: 'an edited assume-unchanged .gitmodules (row Q2, assume-unchanged)',
      seed: notCheckedOut(
        git('update-index', '--assume-unchanged', '.gitmodules'),
        editedGitmodules,
      ),
      ...movedToSub2,
    },
    {
      given: 'a bad update mode in another section and a dry run (row P1, -n)',
      seed: gitmodulesCommitted(`${SECTION}${row('x', 'x', '\tupdate = bogus\n')}`),
      ...dryRun('sub', 'sub2'),
      exit: DONE,
      answer: answered([['sub', 'sub2']]),
    },
    {
      given: 'a CRLF .gitmodules under core.autocrlf=input (row P3)',
      seed: underAutocrlfInput,
      ...movedToSub2,
    },
    {
      given: '.gitmodules moved before the submodule (row P5)',
      seed: notCheckedOut(withKeep),
      ...moving([], ['.gitmodules', 'sub'], 'keep'),
      exit: DONE,
      answer: answered([
        ['.gitmodules', 'keep/.gitmodules'],
        ['sub', 'keep/sub'],
      ]),
    },
    {
      given: '.gitmodules.lock held (row H1)',
      seed: notCheckedOut(configured('core.configLockTimeout', '0'), gitmodulesLocked),
      ...movedToSub2,
    },
    {
      given: 'a path held twice in its section',
      seed: gitmodulesCommitted(`${SECTION}\tpath = sub\n`),
      ...movedToSub2,
    },
    {
      given: 'a section under a suspicious name',
      seed: (dir) => registered(dir, [{ name: '../x', path: 'sub' }]),
      ...movedToSub2,
    },
    {
      given: 'two sections for one path',
      seed: gitmodulesCommitted(`${row('a', 'sub')}${row('b', 'sub')}`),
      ...movedToSub2,
    },
  ]);

  describe.each([
    {
      given: 'a submodule carrying its repository (row C1)',
      seed: (dir: string) => embedded(dir, [own('sub')]),
    },
    {
      given: 'a .git directory that is no repository (row R5)',
      seed: dotGitHoldingNoRepository,
    },
  ])('Given $given', ({ seed }) => {
    describe('When mv moves it', () => {
      it(
        'Then both tools leave the .git directory as it is',
        async () => {
          // Arrange
          const sut = runBoth;
          const { args, call, exit, answer } = movedToSub2;

          // Act
          const result = await sut(seed, args, call);

          // Assert
          const { git, ours } = result;
          const inDotGit = (dir: string) => outsideState(path.join(dir, 'sub2/.git'));
          expect(git.exitCodes).toEqual([exit]);
          expect(ours.attempts).toEqual([answer]);
          expect(ours.state).toEqual(git.state);
          expect(inDotGit(ours.dir)).toEqual(inDotGit(git.dir));
          expect(inDotGit(ours.dir).join('')).not.toContain('worktree');
          expect(readings(ours.dir)).toEqual(readings(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  agree('mv rewrites the path of the section', [
    newPathRow('a space', 'sub 2'),
    newPathRow('a number sign', 'sub#2'),
    newPathRow('a semicolon', 'sub;2'),
    newPathRow('a quote', 'sub"2'),
    newPathRow('a backslash', 'sub\\2'),
    newPathRow('a tab', 'sub\t2'),
    newPathRow('a leading space', ' sub2'),
    newPathRow('a trailing space', 'sub2 '),
    fileShapeRow('a comment on the line of the path', '[submodule "sub"]\n\tpath = sub # c\n'),
    fileShapeRow('header and key on one line', '[submodule "sub"] path = sub\n'),
    fileShapeRow('a key in capitals', '[submodule "sub"]\n\tPATH = sub\n'),
    fileShapeRow('no final newline', '[submodule "sub"]\n\tpath = sub'),
    newPathRow('an accent', 'sub\u00e9'),
    newPathRow('a carriage return', 'sub\r2'),
    fileShapeRow('a byte order mark', `\ufeff${SECTION}`),
    fileShapeRow('a comment on its own line', `# c\n${SECTION}; d\n`),
    fileShapeRow('a continued value', '[submodule "sub"]\n\tpath = su\\\nb\n'),
  ]);

  stops([
    {
      given: 'an unmerged .gitmodules (row D2)',
      seed: notCheckedOut(unmerged('.gitmodules', '100644')),
      ...stoppedAtSub2(
        { code: 'GITMODULES_UNMERGED' },
        'fatal: Cannot change unmerged .gitmodules',
      ),
    },
    {
      given: 'a bad update mode in another section (row P1)',
      seed: gitmodulesCommitted(`${SECTION}${row('x', 'x', '\tupdate = bogus\n')}`),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'INVALID_OPTION', option: 'submodule.x.update' }),
        'submodule.x.update',
      ),
    },
    {
      given: 'a key without a value in another section (row P1)',
      seed: gitmodulesCommitted(`${SECTION}[submodule "x"]\n\tpath\n`),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'CONFIG_MISSING_VALUE' }),
        'submodule.x.path',
      ),
    },
    {
      given: 'a malformed line in another section (row P1)',
      seed: gitmodulesCommitted(`${SECTION}[submodule "x"]\n\t= y\n`),
      ...stoppedAtSub2(expect.objectContaining({ code: 'CONFIG_PARSE_ERROR' }), 'bad config line'),
    },
    {
      given: 'an untracked link as .gitmodules (row P2)',
      seed: notCheckedOut(gitmodulesLinkedUntracked),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'INVALID_INDEX_ENTRY' }),
        "invalid path '.gitmodules'",
      ),
    },
    {
      given: 'a CRLF .gitmodules under core.safecrlf=true (row P3, safecrlf)',
      seed: (dir) => {
        underAutocrlfInput(dir);
        configured('core.safecrlf', 'true')(dir);
      },
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'EOL_ROUND_TRIP_UNSAFE' }),
        'CRLF would be replaced by LF in .gitmodules',
      ),
    },
    {
      given: 'a submodule moved before .gitmodules (row P5)',
      seed: notCheckedOut(withKeep),
      ...moving([], ['sub', '.gitmodules'], 'keep'),
      answer: { error: { code: 'FILE_NOT_FOUND', path: '.gitmodules' } },
      stderr: "fatal: unable to stat '.gitmodules'",
    },
    {
      given: 'a lock wait that is no number (row R7)',
      seed: notCheckedOut(configured('core.configLockTimeout', 'abc')),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'CONFIG_BAD_NUMERIC_VALUE' }),
        'bad numeric config value',
      ),
    },
  ]);

  agree('mv points the .git file and core.worktree at the new place', [
    movedTo('sub2', superproject, 'a submodule and a new name (row A1)'),
    movedTo(
      'e/deep/sub',
      then((dir) => write(dir, 'e/deep/z', 'z\n')),
      'a deeper place (row A2)',
    ),
    {
      given: 'a submodule in a directory moved to the root (row A2b)',
      seed: superproject,
      ...moving([], ['d/s1'], 'up'),
      exit: DONE,
      answer: answered([['d/s1', 'up']]),
    },
    {
      given: 'a section under another name moved twice (row A3)',
      seed: superproject,
      args: ['-c', 'alias.twice=!git mv nm nm2 && git mv nm2 keep/nm3', 'twice'],
      call: async (ctx) => [await mv(ctx, ['nm'], 'nm2'), await mv(ctx, ['nm2'], 'keep/nm3')],
      exit: DONE,
      answer: {
        result: [
          { moved: [{ from: 'nm', to: 'nm2' }], skipped: [] },
          { moved: [{ from: 'nm2', to: 'keep/nm3' }], skipped: [] },
        ],
      },
    },
    {
      given: 'a directory as the destination (row F1)',
      seed: superproject,
      ...moving([], ['sub'], 'keep'),
      exit: DONE,
      answer: answered([['sub', 'keep/sub']]),
    },
    {
      given: 'a directory as the destination, both with a final slash (row F1, slashes)',
      seed: superproject,
      ...moving([], ['sub/'], 'keep/'),
      exit: DONE,
      answer: answered([['sub', 'keep/sub']]),
    },
    {
      given: 'another submodule as the destination (row F2)',
      seed: superproject,
      ...moving([], ['sub'], 'nm'),
      exit: DONE,
      answer: answered([['sub', 'nm/sub']]),
    },
    {
      given: 'a destination beyond a link (row F7)',
      seed: then(linkToADirectory),
      ...moving([], ['sub'], 'lk/sub'),
      exit: DONE,
      answer: answered([['sub', 'lk/sub']]),
    },
    {
      given: 'a destination beyond a link under skipErrors (row F7, -k)',
      seed: then(linkToADirectory),
      ...moving(['-k'], ['sub'], 'lk/sub', { skipErrors: true }),
      exit: DONE,
      answer: answered([['sub', 'lk/sub']]),
    },
    {
      given: 'two submodules for one target under skipErrors (row G2, -k)',
      seed: twoNamedSub,
      ...moving(['-k'], ['sub', 'x/sub'], 'keep', { skipErrors: true }),
      exit: DONE,
      answer: answered([['sub', 'keep/sub']], [['x/sub', 'rename-failed']]),
    },
    {
      given: 'a new name with a final slash (row F5)',
      seed: superproject,
      ...moving([], ['sub'], 'sub2/'),
      exit: DONE,
      answer: answered([['sub', 'sub2']]),
    },
    movedTo('a', then(without('a')), 'a tracked file absent from disk as the target (row K1)'),
    movedTo(
      'sub2',
      then(gitmodulesAbsent),
      'a recorded .gitmodules absent from disk (row B4, populated)',
    ),
    movedTo(
      'sub2',
      then(gitmodulesUnrecorded, gitmodulesAbsent),
      'no .gitmodules at all (row B4, populated, unrecorded)',
    ),
    movedTo(
      'sub2',
      then(configured('core.configLockTimeout', '0'), gitmodulesLocked),
      '.gitmodules.lock held (row H1, populated)',
    ),
    movedTo(
      'sub2',
      then(committed('.gitmodules', row('elsewhere', 'elsewhere'))),
      'no section for the path (row B3, populated)',
    ),
    movedTo('sub2', then(dotGitLinkedToAPointer), 'a .git link to a pointer file (row R3b)'),
    movedTo('sub2', then(absolutePointers), 'absolute pointers (row R2)'),
    movedTo('sub2', then(worktreeElsewhere), 'core.worktree naming another directory (row R4)'),
    movedTo('sub2', then(worktreeUnset), 'no core.worktree (row H8)'),
    movedTo(
      'sub2',
      then(configured('submodule.sub.active', 'false')),
      'a submodule not active (row R8)',
    ),
  ]);

  describe('Given a .git link to a pointer file outside the superproject (row R3b, outside)', () => {
    describe('When mv moves the submodule', () => {
      it(
        'Then git writes beyond the link and tsgit refuses without writing there',
        async () => {
          // Arrange
          const sut = runBoth;
          const { args, call } = movingAsOpened(['sub'], 'sub2');
          const pointerOf = (dir: string): string =>
            readFileSync(path.join(path.dirname(dir), 'outside/ptr'), 'utf8');
          const worktreeOf = (dir: string): string =>
            theirs(dir, 'config', '--file', inModule(dir), 'core.worktree');

          // Act
          const result = await sut(then(dotGitLinkedOutside), args, call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([DONE]);
          expect(pointerOf(git.dir)).toBe('gitdir: ../.git/modules/sub\n');
          expect(worktreeOf(git.dir)).toBe('../../../sub2\n');
          expect(ours.attempts).toEqual([
            { error: { code: 'PERMISSION_DENIED', path: path.join(ours.dir, 'sub2/.git') } },
          ]);
          expect(pointerOf(ours.dir)).toBe(POINTER_OUTSIDE);
          expect(worktreeOf(ours.dir)).toBe('../../../sub\n');
          expect([existsSync(`${ours.dir}/sub`), existsSync(`${ours.dir}/sub2`)]).toEqual([
            false,
            true,
          ]);
          expect(readFileSync(path.join(ours.dir, '.gitmodules'), 'utf8')).toContain(
            '\tpath = sub2\n',
          );
          expect(theirs(ours.dir, 'diff', '--cached', '--name-only')).toBe('');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { given: 'relative', pointer: () => 'own' },
    { given: 'absolute', pointer: (dir: string) => `${dir}/sub/own` },
  ])(
    'Given a $given .git file that names a repository in its own checkout (row R6)',
    ({ pointer }) => {
      describe('When mv moves the submodule', () => {
        it(
          'Then both tools make the named directory again with a config alone, and status dies',
          async () => {
            // Arrange
            const sut = runBoth;
            const { args, call } = moving([], ['sub'], 'sub2');

            // Act
            const result = await sut(repositoryInsideCheckout(pointer), args, call);

            // Assert
            const { git, ours } = result;
            expect(git.exitCodes).toEqual([DONE]);
            expect(ours.attempts).toEqual([answered([['sub', 'sub2']])]);
            expect(withoutOwnIndex(ours.state)).toEqual(withoutOwnIndex(git.state));
            expect(ours.state.workTree.filter((entry) => entry.startsWith('sub/'))).toEqual([
              'sub/',
              'sub/own/',
              'sub/own/config = [core]\n\tworktree = ../../sub2\n',
            ]);
            expect(readFileSync(path.join(ours.dir, 'sub2/.git'), 'utf8')).toBe(
              'gitdir: ../sub/own\n',
            );
            expect(ours.state.status.exitCode).toBe(FATAL);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each(CLIMBING_POINTERS)(
    'Given a .git file that climbs after a link, $given (row R9)',
    (climbing) => {
      describe('When mv moves the submodule', () => {
        it(
          'Then both tools connect the repository the kernel reaches and leave the decoy',
          async () => {
            // Arrange
            const sut = runBoth;
            const { args, call } = moving([], ['sub'], 'sub2');
            const seed = then((dir) => throughClimbingPointer(dir, 'sub', climbing));
            const inPlaces = (dir: string) =>
              [climbing.real, climbing.decoy].map((place) => outsideState(path.join(dir, place)));
            const worktreeIn = (dir: string, place: string): string =>
              theirs(
                dir,
                'config',
                '--file',
                path.join(dir, place, 'config'),
                'core.worktree',
              ).trim();

            // Act
            const result = await sut(seed, args, call);

            // Assert
            const { git, ours } = result;
            expect(git.exitCodes).toEqual([DONE]);
            expect(ours.attempts).toEqual([answered([['sub', 'sub2']])]);
            expect(ours.state).toEqual(git.state);
            expect(inPlaces(ours.dir)).toEqual(inPlaces(git.dir));
            expect(path.resolve(ours.dir, climbing.real, worktreeIn(ours.dir, climbing.real))).toBe(
              path.join(ours.dir, 'sub2'),
            );
            expect(
              path.resolve(ours.dir, climbing.decoy, worktreeIn(ours.dir, climbing.decoy)),
            ).toBe(path.join(ours.dir, 'sub'));
            expect(readings(ours.dir)).toEqual(readings(git.dir));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a .git file that names a repository outside the superproject (row R1)', () => {
    describe('When mv moves the submodule', () => {
      it(
        'Then both tools write there alike',
        async () => {
          // Arrange
          const sut = runBoth;
          const { args, call } = moving([], ['sub'], 'sub2');

          // Act
          const result = await sut(repositoryOutside, args, call);

          // Assert
          const { git, ours } = result;
          const beside = (dir: string) => outsideState(path.join(path.dirname(dir), 'outside'));
          expect(git.exitCodes).toEqual([DONE]);
          expect(ours.attempts).toEqual([answered([['sub', 'sub2']])]);
          expect(ours.state).toEqual(git.state);
          expect(beside(ours.dir)).toEqual(beside(git.dir));
          expect(readings(ours.dir)).toEqual(readings(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  stops([
    {
      given: 'two submodules for one target (row G2)',
      seed: twoNamedSub,
      ...moving([], ['sub', 'x/sub'], 'keep'),
      answer: { error: expect.objectContaining({ code: 'DIRECTORY_NOT_EMPTY' }) },
      stderr: "fatal: renaming 'x/sub' to 'keep/sub' failed: Directory not empty",
    },
    {
      given: 'a locked module config (row H2)',
      seed: then(lockedModule('sub')),
      ...moving([], ['sub'], 'sub2'),
      answer: configLocked,
      stderr: UNRECORDED_WORKTREE,
    },
    {
      given: 'a locked module config under skipErrors (row H2, -k)',
      seed: then(lockedModule('sub')),
      ...moving(['-k'], ['sub'], 'sub2', { skipErrors: true }),
      answer: configLocked,
      stderr: UNRECORDED_WORKTREE,
    },
    {
      given: 'core.worktree held twice (row H2, twice)',
      seed: then(worktreeTwice),
      ...moving([], ['sub'], 'sub2'),
      answer: { error: expect.objectContaining({ code: 'CONFIG_MULTIPLE_VALUES' }) },
      stderr: UNRECORDED_WORKTREE,
    },
    {
      given: 'an untracked link as .gitmodules (row P2, populated)',
      seed: then(gitmodulesLinkedUntracked),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'INVALID_INDEX_ENTRY' }),
        "invalid path '.gitmodules'",
      ),
    },
    {
      given: 'an unmerged .gitmodules (row D2, populated)',
      seed: then(unmerged('.gitmodules', '100644')),
      ...stoppedAtSub2(
        { code: 'GITMODULES_UNMERGED' },
        'fatal: Cannot change unmerged .gitmodules',
      ),
    },
    {
      given: 'a bad update mode in another section (row P1, populated)',
      seed: then(committed('.gitmodules', `${SECTION}${row('x', 'x', '\tupdate = bogus\n')}`)),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'INVALID_OPTION', option: 'submodule.x.update' }),
        'submodule.x.update',
      ),
    },
    {
      given: 'a lock wait that is no number (row R7, populated)',
      seed: then(configured('core.configLockTimeout', 'abc')),
      ...stoppedAtSub2(
        expect.objectContaining({ code: 'CONFIG_BAD_NUMERIC_VALUE' }),
        'bad numeric config value',
      ),
    },
  ]);

  agree('mv moves a directory and follows the submodules inside it', [
    {
      given: 'a directory holding two submodules and a new name (row A4)',
      seed: superproject,
      ...moving([], ['d'], 'e'),
      exit: DONE,
      answer: answered(directoryMoved('e')),
    },
    {
      given: 'a directory holding two submodules and a deeper place (row A4, deeper)',
      seed: superproject,
      ...moving([], ['d'], 'keep/deep'),
      exit: DONE,
      answer: answered(directoryMoved('keep/deep/d')),
    },
    {
      given: 'a submodule, an absent source and a directory under skipErrors (row E3, -k)',
      seed: superproject,
      ...moving(['-k'], ['sub', 'nosuch', 'd'], 'keep', { skipErrors: true }),
      exit: DONE,
      answer: answered(
        [...directoryMoved('keep/d'), ['sub', 'keep/sub']],
        [['nosuch', 'bad-source']],
      ),
    },
    {
      given: 'a directory that holds only a submodule, moved beyond a link (row W5)',
      seed: onlyASubmoduleBesideALink,
      ...moving([], ['p'], 'lk/p'),
      exit: DONE,
      answer: answered([['p/s', 'lk/p/s']]),
    },
    {
      given: 'a directory moved beyond a link under skipErrors (row F7d, -k)',
      seed: then(linkToADirectory),
      ...moving(['-k'], ['d'], 'lk/d', { skipErrors: true }),
      exit: DONE,
      answer: answered(
        [
          ['d/s1', 'lk/d/s1'],
          ['d/s2', 'lk/d/s2'],
        ],
        [['d/f', 'destination-beyond-symlink']],
      ),
    },
    {
      given: 'a submodule whose target lacks its parent under skipErrors (row F6, -k)',
      seed: superproject,
      ...moving(['-k'], ['sub'], 'zz/y', { skipErrors: true }),
      exit: DONE,
      answer: answered([], [['sub', 'rename-failed']]),
    },
    {
      given: 'a submodule in a linked worktree (row L)',
      seed: linkedWorktree,
      at: 'wt',
      ...movingAsOpened(['sub'], 'e/sub'),
      exit: DONE,
      answer: answered([['sub', 'e/sub']]),
    },
    {
      given: 'a directory of submodules in a linked worktree (row L, directory)',
      seed: linkedWorktree,
      at: 'wt',
      ...movingAsOpened(['d'], 'e/d'),
      exit: DONE,
      answer: answered(directoryMoved('e/d')),
    },
  ]);

  describe('Given a directory whose target lacks its parent, under skipErrors (row F6d, -k)', () => {
    describe('When mv moves it', () => {
      it(
        'Then both tools delete the directory and leave each .git file alone at its new place',
        async () => {
          // Arrange
          const sut = runBoth;
          const { args, call } = moving(['-k'], ['d'], 'zz/y', { skipErrors: true });

          // Act
          const result = await sut(superproject, args, call);

          // Assert
          const { git, ours } = result;
          const touched = (entries: ReadonlyArray<string>) =>
            entries.filter((entry) => /^(d|zz)\//.test(entry));
          expect(git.exitCodes).toEqual([DONE]);
          expect(ours.attempts).toEqual([
            answered(directoryMoved('zz/y'), [['d', 'rename-failed']]),
          ]);
          expect(touched(ours.state.workTree)).toEqual([
            'zz/',
            'zz/y/',
            'zz/y/s1/',
            'zz/y/s1/.git = gitdir: ../../../.git/modules/d/s1\n',
            'zz/y/s2/',
            'zz/y/s2/.git = gitdir: ../../../.git/modules/d/s2\n',
          ]);
          expect(ours.state).toEqual(git.state);
          expect(readings(ours.dir)).toEqual(readings(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  stops([
    {
      given: 'a locked module config on the first member of the first directory (row I1)',
      seed: then(lockedModule('d/s1')),
      ...moving([], ['d', 'nm'], 'keep'),
      answer: configLockedOf('d/s1'),
      stderr: "fatal: could not set 'core.worktree' to '../../../../keep/d/s1'",
    },
    {
      given: 'a locked module config on the second named submodule (row I2)',
      seed: then(lockedModule('sub')),
      ...moving([], ['nm', 'sub', 'd'], 'keep'),
      answer: configLocked,
      stderr: "fatal: could not set 'core.worktree' to '../../../keep/sub'",
    },
  ]);

  describe('Given the nested fixture, seeded twice', () => {
    describe('When neither tool moves anything', () => {
      it(
        'Then both copies hold every level',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(threeLevels, ['rev-parse', 'HEAD'], async () => null);

          // Assert
          for (const side of [result.git, result.ours]) {
            for (const dotGit of innerDotGits('p/nest', 2)) {
              expect(existsSync(path.join(side.dir, dotGit))).toBe(true);
            }
            expect(side.state.modules).toEqual([
              'p/nest',
              'p/nest/modules/inner',
              'p/nest/modules/inner/modules/inner',
            ]);
          }
        },
        ROW_TIMEOUT,
      );
    });
  });

  agree('mv connects the nested submodules of a moved one', [
    { given: 'a nested submodule and a new name (row A4c)', seed: nested, ...nestMoved },
    {
      given: 'a nested submodule and a deeper place (row A4c, deeper)',
      seed: nestedThen(committed('keep/x', 'x\n')),
      ...moving([], ['nest'], 'keep'),
      exit: DONE,
      answer: answered([['nest', 'keep/nest']]),
    },
    {
      given: 'three levels moved inside a directory (row A4d)',
      seed: threeLevels,
      ...moving([], ['p'], 'keep'),
      exit: DONE,
      answer: answered([['p/nest', 'keep/p/nest']]),
    },
    {
      given: 'a nested submodule not active (row S1)',
      seed: nestedThen(inNest('config', 'submodule.inner.active', 'false')),
      ...nestMoved,
    },
    {
      given: 'a nested submodule without a section (row S4)',
      seed: nestedThen((dir) => write(dir, 'nest/.gitmodules', '')),
      ...nestMoved,
    },
    {
      given: 'a nested submodule without its directory (row S6)',
      seed: nestedThen(without('nest/inner')),
      ...nestMoved,
    },
    { given: 'a nested submodule never cloned (row S3)', seed: innerNeverCloned, ...nestMoved },
    {
      given: 'a lock wait that is no number in the config of the moved one (row H9)',
      seed: nestedThen(inNest('config', 'core.configLockTimeout', 'abc')),
      ...nestMoved,
    },
  ]);

  stops([
    {
      given: 'a nested .git that is a directory (row S2)',
      seed: nestedThen(innerEmbedded),
      ...stoppedAtNest2(denied, "/nest2/inner/.git' for writing: Is a directory"),
    },
    {
      given: 'a bad update mode in the nested .gitmodules (row S7)',
      seed: nestedThen((dir) =>
        appendFileSync(path.join(dir, 'nest/.gitmodules'), '\tupdate = bogus\n'),
      ),
      ...stoppedAtNest2(
        expect.objectContaining({ code: 'INVALID_OPTION', option: 'submodule.inner.update' }),
        'submodule.inner.update',
      ),
    },
    {
      given: 'a locked config of the nested submodule (row H9)',
      seed: nestedThen(lockedModule(INNER_MODULE)),
      ...stoppedAtNest2(
        expect.objectContaining({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: expect.stringContaining(`.git/modules/${INNER_MODULE}/config.lock`),
        }),
        "fatal: could not set 'core.worktree' to '../../../../../nest2/inner'",
      ),
    },
  ]);

  describe('Given a moved submodule that keeps its repository (row S9)', () => {
    describe('When mv moves it', () => {
      it(
        'Then both tools leave the nested one alone',
        async () => {
          // Arrange
          const sut = runBoth;
          const seed: Seed = (dir) => nestedEmbeddedIn(dir, 'nest');

          // Act
          const result = await sut(seed, movingNest.args, movingNest.call);

          // Assert
          const { git, ours } = result;
          const inDotGit = (dir: string) => outsideState(path.join(dir, 'nest2/.git'));
          expect(git.exitCodes).toEqual([DONE]);
          expect(ours.attempts).toEqual([answered([['nest', 'nest2']])]);
          expect(ours.state).toEqual(git.state);
          expect(inDotGit(ours.dir)).toEqual(inDotGit(git.dir));
          expect(readings(ours.dir)).toEqual(readings(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a nested path that is a link out of the superproject (row T5)', () => {
    describe('When mv moves the outer one', () => {
      it(
        'Then git writes beyond the link and tsgit refuses without writing there',
        async () => {
          // Arrange
          const sut = runBoth;
          const seed = nestedThen(innerLeadingOut);
          const pointerIn = (dir: string): string =>
            readFileSync(path.join(path.dirname(dir), 'outside/.git'), 'utf8');

          // Act
          const result = await sut(seed, movingNest.args, movingNest.call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([DONE]);
          expect(pointerIn(git.dir)).toBe('gitdir: ../work/.git/modules/nest/modules/inner\n');
          expect(ours.attempts).toEqual([{ error: denied }]);
          expect(pointerIn(ours.dir)).toBe('gitdir: ../../.git/modules/nest/modules/inner\n');
          expect(outsideState(path.join(path.dirname(ours.dir), 'outside'))).toEqual([
            '.git = gitdir: ../../.git/modules/nest/modules/inner\n',
            'a = a\n',
          ]);
          expect([existsSync(`${ours.dir}/nest`), existsSync(`${ours.dir}/nest2`)]).toEqual([
            false,
            true,
          ]);
          expect(readFileSync(path.join(ours.dir, 'nest2/.git'), 'utf8')).toBe(
            'gitdir: ../.git/modules/nest\n',
          );
          expect(readFileSync(gitmodulesAt(ours.dir), 'utf8')).toContain('\tpath = nest2\n');
          expect(theirs(ours.dir, 'diff', '--cached', '--name-only')).toBe('');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a commondir that names a repository outside, a nested .git linked into it (row W1)', () => {
    describe('When mv moves the outer one', () => {
      it(
        'Then both tools move it and leave the repository outside as it is',
        async () => {
          // Arrange
          const sut = runBoth;
          const seed = sharingOutside(linkedToVictim('nest/inner/.git', 'config'));

          // Act
          const result = await sut(seed, movingNest.args, movingNest.call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([DONE]);
          expect(ours.attempts).toEqual([answered([['nest', 'nest2']])]);
          expect(ours.state).toEqual(git.state);
          expect(victimState(ours.dir)).toEqual(victimState(git.dir));
          expect(victimState(ours.dir).join('')).not.toContain('worktree');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      given: 'a nested .git linked to its HEAD',
      spoil: linkedToVictim('nest/inner/.git', 'HEAD'),
    },
    { given: 'a nested path linked to it', spoil: linkedToVictim('nest/inner', '.') },
    {
      given: 'the config of the moved one linked to its config',
      spoil: linkedToVictim('.git/modules/nest/config', 'config'),
    },
  ])(
    'Given a commondir that names a repository outside and $given (row W1, active)',
    ({ spoil }) => {
      describe('When mv moves the outer one', () => {
        it(
          'Then git writes in that repository and tsgit refuses without writing there',
          async () => {
            // Arrange
            const sut = runBoth;
            const seed = sharingOutside(activeInVictim, spoil);
            const untouched = await sut(seed, ['rev-parse', 'HEAD'], async () => null);

            // Act
            const result = await sut(seed, movingNest.args, movingNest.call);

            // Assert
            const { git, ours } = result;
            expect(git.exitCodes).toEqual([DONE]);
            expect(victimState(git.dir)).not.toEqual(victimState(untouched.git.dir));
            expect(ours.attempts).toEqual([{ error: denied }]);
            expect(victimState(ours.dir)).toEqual(victimState(untouched.ours.dir));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a moved submodule that is a linked worktree and holds a nested one (row L2)', () => {
    describe.each([
      { how: 'to a new name', to: 'nest2', at: 'nest2' },
      { how: 'one level deeper', to: 'keep', at: 'keep/nest' },
    ])('When mv moves it $how', ({ to, at }) => {
      it(
        'Then both tools connect the nested one and write core.worktree in the named directory',
        async () => {
          // Arrange
          const sut = runBoth;
          const { args, call } = moving([], ['nest'], to);
          const seed: Seed = (dir) => {
            nestedWorktreeIn(dir, 'nest');
            committed('keep/x', 'x\n')(dir);
          };
          const main = (dir: string) => outsideState(path.join(path.dirname(dir), 'main'));

          // Act
          const result = await sut(seed, args, call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([DONE]);
          expect(ours.attempts).toEqual([answered([['nest', at]])]);
          expect(ours.state).toEqual(git.state);
          expect(main(ours.dir)).toEqual(main(git.dir));
          expect(readFileSync(path.join(ours.dir, at, 'inner/.git'), 'utf8')).toContain(
            'main/.git/worktrees/nest/modules/inner\n',
          );
          expect(readings(ours.dir)).toEqual(readings(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { given: 'its checkout in place', seed: moduleInsideAnother },
    {
      given: 'its checkout gone',
      seed: (dir: string) => {
        moduleInsideAnother(dir);
        without('nest/q')(dir);
      },
    },
  ])(
    'Given a nested submodule whose repository lies inside another one, $given (row S10)',
    ({ seed }) => {
      describe('When mv moves the outer one', () => {
        it(
          'Then both tools refuse the inner name and leave the same state',
          async () => {
            // Arrange
            const sut = runBoth;
            const config = (dir: string): string =>
              readFileSync(path.join(dir, '.git/modules/nest/modules/x/y/config'), 'utf8');

            // Act
            const result = await sut(seed, movingNest.args, movingNest.call);

            // Assert
            const { git, ours } = result;
            expect(git.exitCodes).toEqual([FATAL]);
            expect(wordsOfGit(seed, movingNest.args)).toMatch(
              /^fatal: refusing to create\/use '.*\/\.git\/modules\/nest\/modules\/x\/y' in another submodule's {2}git dir\.$/m,
            );
            expect(ours.attempts).toEqual([
              { error: { code: 'SUBMODULE_GIT_DIR_NESTED', name: 'x/y', inside: 'x' } },
            ]);
            expect(ours.state).toEqual(git.state);
            expect(config(ours.dir)).toBe(config(git.dir));
            expect(config(ours.dir)).toContain('worktree = ../../../../../../nest/q\n');
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a nested submodule named inside another one, no repository there (row S10)', () => {
    describe('When mv moves the outer one', () => {
      it(
        'Then both tools refuse the inner name and make neither of its directories',
        async () => {
          // Arrange
          const sut = runBoth;
          const inside = '.git/modules/nest/modules/x/y';
          const seed: Seed = (dir) => {
            moduleInsideAnother(dir);
            without('nest/q')(dir);
            without(inside)(dir);
          };

          // Act
          const result = await sut(seed, movingNest.args, movingNest.call);

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([FATAL]);
          expect(ours.attempts).toEqual([
            { error: { code: 'SUBMODULE_GIT_DIR_NESTED', name: 'x/y', inside: 'x' } },
          ]);
          expect(ours.state).toEqual(git.state);
          for (const { dir } of [git, ours]) {
            expect(existsSync(path.join(dir, 'nest2/p'))).toBe(true);
            expect(existsSync(path.join(dir, 'nest2/q'))).toBe(false);
            expect(existsSync(path.join(dir, inside))).toBe(false);
          }
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(process.getuid?.() === 0)('under a mode that refuses', () => {
    stops([
      {
        given: 'an unreadable index of the moved submodule (row S8)',
        seed: nested,
        ...under(UNREADABLE_NEST_INDEX, movingNest),
        answer: { error: denied },
        stderr: 'index file open failed: Permission denied',
      },
    ]);

    stops([
      {
        given: 'an unreadable module config (row H2, unreadable)',
        seed: superproject,
        ...movingUnder(UNREADABLE_CONFIG, [], 'sub2'),
        answer: { error: denied },
        stderr: UNRECORDED_WORKTREE,
      },
      {
        given: 'a read-only .git file (row H5)',
        seed: superproject,
        ...movingUnder(READ_ONLY_GITFILE, [], 'sub2'),
        answer: { error: denied },
        stderr: "fatal: could not open 'sub2/.git' for writing: Permission denied",
      },
      {
        given: 'a directory whose new place may not be made, under skipErrors (row H4d, -k)',
        seed: superproject,
        ...under(READ_ONLY_KEEP, moving(['-k'], ['d'], 'keep/d', { skipErrors: true })),
        answer: { error: denied },
        stderr: 'fatal: could not create directories for keep/d/s1/.git',
      },
      {
        given: 'a read-only parent of the target (row H4)',
        seed: superproject,
        ...movingUnder(READ_ONLY_PARENT, [], 'keep/deep/sub'),
        answer: { error: denied },
        stderr: "fatal: renaming 'sub' to 'keep/deep/sub' failed: Permission denied",
      },
    ]);

    agree('mv skips a refused rename', [
      {
        given: 'a read-only parent of the target under skipErrors (row H4, -k)',
        seed: superproject,
        ...movingUnder(READ_ONLY_PARENT, ['-k'], 'keep/deep/sub', { skipErrors: true }),
        exit: DONE,
        answer: answered([], [['sub', 'rename-failed']]),
      },
    ]);
  });
});
