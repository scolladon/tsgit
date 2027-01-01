/**
 * Cross-tool interop — one seed, the same submodule command run by git and by tsgit, the same
 * answer and the same state left.
 *
 * @proves
 *   surface:        rm, stash push, submodule init, submodule add, submodule update, submodule sync, submodule deinit, submodule list
 *   bucket:         cross-tool-interop
 *   unique:         the keys, rows, links and linked worktrees that decide what a submodule command refuses, and in which order it writes
 *   interopSurface: submodule
 */
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { add as stagePaths } from '../../src/application/commands/add.js';
import { mergeRun } from '../../src/application/commands/merge.js';
import { rebaseRun } from '../../src/application/commands/rebase.js';
import { rm } from '../../src/application/commands/rm.js';
import { stashPush } from '../../src/application/commands/stash.js';
import { status } from '../../src/application/commands/status.js';
import {
  type SubmoduleAddOptions,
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
  based,
  embedded,
  PEER_URL,
  registered,
  removeSites,
  row,
  runBoth,
  SECOND,
  type Sub,
  spawnGit,
  theirs,
  updated,
  upstream,
} from './submodule-gitfile-fixtures.js';

const ROW_TIMEOUT = 60_000;
const DONE = 0;
const FATAL = 128;

type Seed = (dir: string) => void;

/** One command, as git takes it and as tsgit does. */
interface Command {
  readonly args: ReadonlyArray<string>;
  readonly call: (ctx: Context) => Promise<unknown>;
}

interface Row extends Command {
  readonly given: string;
  readonly seed: Seed;
  readonly exit: number;
  /** What tsgit refuses with; it answers when there is none. */
  readonly refusal?: object;
  /** Files the state does not hold, compared byte for byte. */
  readonly files?: ReadonlyArray<string>;
}

const submodule = (...args: ReadonlyArray<string>): ReadonlyArray<string> => [
  'submodule',
  '-q',
  ...args,
];

const INIT: Command = { args: submodule('init'), call: (ctx) => submoduleInit(ctx) };
const UPDATE: Command = { args: submodule('update'), call: (ctx) => submoduleUpdate(ctx) };
const UPDATE_INIT: Command = {
  args: submodule('update', '--init'),
  call: (ctx) => submoduleUpdate(ctx, { init: true }),
};
const SYNC: Command = { args: submodule('sync'), call: (ctx) => submoduleSync(ctx) };
const SYNC_RECURSIVE: Command = {
  args: submodule('sync', '--recursive'),
  call: (ctx) => submoduleSync(ctx, { recursive: true }),
};
const LIST: Command = { args: ['submodule', 'status'], call: (ctx) => submoduleList(ctx) };
const LIST_RECURSIVE: Command = {
  args: ['submodule', 'status', '--recursive'],
  call: (ctx) => submoduleList(ctx, { recursive: true }),
};
const STATUS: Command = { args: ['status', '--porcelain'], call: (ctx) => status(ctx) };
const RM_A: Command = { args: ['rm', '-q', 'a'], call: (ctx) => rm(ctx, ['a']) };

const RM_FORCE_A: Command = {
  args: ['rm', '-q', '-f', 'a'],
  call: (ctx) => rm(ctx, ['a'], { force: true }),
};

const deinit = (at: string, { force = false } = {}): Command => ({
  args: submodule('deinit', ...(force ? ['-f'] : []), '--', at),
  call: (ctx) => submoduleDeinit(ctx, { paths: [at], force }),
});

const add = (at: string, options: Omit<SubmoduleAddOptions, 'url' | 'path'> = {}): Command => ({
  args: submodule(
    'add',
    ...(options.name === undefined ? [] : ['--name', options.name]),
    '--',
    PEER_URL,
    at,
  ),
  call: (ctx) => submoduleAdd(ctx, { url: PEER_URL, path: at, ...options }),
});

const inDir =
  (...steps: ReadonlyArray<Seed>): Seed =>
  (dir) => {
    for (const step of steps) step(dir);
  };

const own = (name: string): Sub => ({ name, path: name });
const A = own('a');

const registeredWith =
  (...subs: ReadonlyArray<Sub>): Seed =>
  (dir) =>
    registered(dir, subs);

const updatedWith =
  (...subs: ReadonlyArray<Sub>): Seed =>
  (dir) =>
    updated(dir, subs);

const embeddedA: Seed = (dir) => embedded(dir, [A]);

const gitmodules =
  (text: string): Seed =>
  (dir) =>
    write(dir, '.gitmodules', text);

const committed: Seed = (dir) => {
  theirs(dir, 'commit', '-q', '-a', '-m', 'edited');
};

const configured =
  (...args: ReadonlyArray<string>): Seed =>
  (dir) => {
    theirs(dir, 'config', ...args);
  };

/** Lines git's writer does not produce, a key without a value first. */
const configLines =
  (text: string): Seed =>
  (dir) =>
    appendFileSync(path.join(dir, '.git/config'), text);

const siteOf = (dir: string): string => path.dirname(dir);

const agree = (when: string, rows: ReadonlyArray<Row>): void => {
  describe.each(rows)('Given $given', ({ seed, args, call, exit, refusal, files = [] }) => {
    describe(`When ${when} runs`, () => {
      it(
        'Then both tools answer alike and leave the same state',
        async () => {
          // Arrange
          const sut = runBoth;
          const answer = refusal === undefined ? { result: expect.anything() } : { error: refusal };

          // Act
          const result = await sut(seed, args, call);

          // Assert
          const { git, ours } = result;
          const bytesIn = (dir: string) =>
            files.map((file) => readFileSync(path.join(dir, file), 'latin1'));
          expect(git.exitCodes).toEqual([exit]);
          expect(ours.attempts).toEqual([answer]);
          expect(ours.state).toEqual(git.state);
          expect(bytesIn(ours.dir)).toEqual(bytesIn(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });
};

const badMode = (name: string, value: string) => ({
  code: 'INVALID_OPTION',
  option: `submodule.${name}.update`,
  reason: `invalid value '${value}'`,
});
const badActive = {
  code: 'CONFIG_BAD_BOOLEAN_VALUE',
  key: 'submodule.a.active',
  source: expect.any(String),
  value: 'zz',
};
const missing = (key: string) => expect.objectContaining({ code: 'CONFIG_MISSING_VALUE', key });

/** `a/.git` names the module by an absolute path that goes through a link. */
const gitfileThroughLink: Seed = (dir) => {
  const site = siteOf(dir);
  mkdirSync(path.join(site, 'other/deep'), { recursive: true });
  symlinkSync('../../work', path.join(site, 'other/deep/l'));
  write(dir, 'a/.git', `gitdir: ${site}/other/deep/l/.git/modules/a\n`);
};

const ROW_A = row('a', 'a');
const VALUELESS_URL = '\turl\n';

afterAll(removeSites);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update agreement', () => {
  agree('update', [
    {
      given: 'a .git file whose absolute path goes through a link',
      seed: inDir(updatedWith(A), gitfileThroughLink),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'a repository of its own that records an absolute work tree',
      seed: inDir(embeddedA, configured('submodule.a.url', PEER_URL), (dir) =>
        theirs(dir, 'config', '-f', 'a/.git/config', 'core.worktree', path.join(dir, 'a')),
      ),
      ...UPDATE,
      exit: DONE,
      files: ['a/.git/config'],
    },
    {
      given: 'a deactivated submodule with a url without a value',
      seed: inDir(
        registeredWith(A),
        configLines(`[submodule "a"]\n\tactive = false\n${VALUELESS_URL}`),
      ),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'update = none and a url without a value',
      seed: inDir(
        registeredWith(A),
        configLines(`[submodule "a"]\n\tactive = true\n\tupdate = none\n${VALUELESS_URL}`),
      ),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'update = none and an active that is no boolean',
      seed: inDir(
        registeredWith(A),
        configLines('[submodule "a"]\n\tactive = zz\n\tupdate = none\n'),
      ),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'an active that is no boolean',
      seed: inDir(updatedWith(A), configured('submodule.a.active', 'zz')),
      ...UPDATE,
      exit: FATAL,
      refusal: badActive,
    },
    {
      given: 'an active that is no boolean for a name without a gitlink',
      seed: inDir(updatedWith(A), configured('submodule.gone.active', 'zz')),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'a gitlink only their side and ours hold and an update mode git refuses',
      seed: inDir(updatedWith(A), conflicted(2, 3), gitmodules(`${ROW_A}\tupdate = !x\n`)),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'an update without a value and a mode that wins over it',
      seed: inDir(updatedWith(A), configLines('[submodule "a"]\n\tupdate\n')),
      args: submodule('update', '--checkout'),
      call: (ctx) => submoduleUpdate(ctx, { mode: 'checkout' }),
      exit: FATAL,
      refusal: missing('submodule.a.update'),
    },
    {
      given: 'a name whose later section gives another path',
      seed: inDir(registeredWith({ name: 'a', path: 'p' }), (dir) => {
        theirs(dir, 'update-index', '--add', '--cacheinfo', `160000,${SECOND},q`);
        gitmodules(`${row('a', 'p')}${row('a', 'q')}`)(dir);
      }),
      ...UPDATE_INIT,
      exit: FATAL,
      refusal: { code: 'SUBMODULE_NAME_NOT_FOUND', path: 'p' },
    },
  ]);
});

/** `submodule.active` covers `a` and `b`, and `b` says of itself what is no boolean. */
const secondActiveMalformed: Seed = inDir(
  registeredWith(A, own('b')),
  configLines('[submodule]\n\tactive = .\n[submodule "b"]\n\tactive = zz\n'),
);
const badActiveOfB = { ...badActive, key: 'submodule.b.active' };

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule init agreement', () => {
  agree('update --init', [
    {
      given: 'submodule.active and a second submodule whose active is no boolean',
      seed: secondActiveMalformed,
      ...UPDATE_INIT,
      exit: FATAL,
      refusal: badActiveOfB,
    },
  ]);
  agree('init', [
    {
      given: 'submodule.active and a second submodule whose active is no boolean',
      seed: secondActiveMalformed,
      ...INIT,
      exit: FATAL,
      refusal: badActiveOfB,
    },
    {
      given: 'a second submodule whose active is no boolean, and no submodule.active',
      seed: inDir(registeredWith(A, own('b')), configured('submodule.b.active', 'zz')),
      ...INIT,
      exit: FATAL,
      refusal: badActiveOfB,
    },
    {
      given: 'submodule.active and a second submodule without a url',
      seed: inDir(
        registeredWith(A, own('b')),
        configured('submodule.active', '.'),
        gitmodules(`${row('a', 'a')}[submodule "b"]\n\tpath = b\n`),
      ),
      ...INIT,
      exit: FATAL,
      refusal: {
        code: 'INVALID_OPTION',
        option: 'submodule.b.url',
        reason: 'no url in .gitmodules',
      },
    },
    {
      given: 'an active that is no boolean',
      seed: inDir(registeredWith(A), configured('submodule.a.active', 'zz')),
      ...INIT,
      exit: FATAL,
      refusal: badActive,
    },
    {
      given: 'a deactivated submodule with a url without a value',
      seed: inDir(
        registeredWith(A),
        configLines(`[submodule "a"]\n\tactive = false\n${VALUELESS_URL}`),
      ),
      ...INIT,
      exit: FATAL,
      refusal: missing('submodule.a.url'),
    },
    {
      given: 'a name whose path and url stand in two sections',
      seed: inDir(
        registeredWith(A),
        gitmodules(`[submodule "a"]\n\tpath = a\n[submodule "a"]\n\turl = ${PEER_URL}\n`),
      ),
      ...INIT,
      exit: DONE,
    },
    {
      given: 'an update mode git refuses, then one it takes',
      seed: inDir(registeredWith(A), gitmodules(`${ROW_A}\tupdate = !x\n\tupdate = merge\n`)),
      ...INIT,
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
    {
      given: 'an update mode git refuses and no gitlink',
      seed: inDir(based, gitmodules(`${ROW_A}\tupdate = !x\n`)),
      ...INIT,
      exit: DONE,
    },
  ]);
});

/** `a` checked out while the superproject's own remote and the row's url are relative. */
const relativeTo = (origin: string, sub: Sub = A): Seed =>
  inDir(
    updatedWith(sub),
    configured('remote.origin.url', origin),
    gitmodules(`[submodule "${sub.name}"]\n\tpath = ${sub.path}\n\turl = ../a.git\n`),
  );

/** A repository beside the superproject that has `url` for its submodule `at`. */
const peerHolding = (dir: string, name: string, url: string, at: string): void => {
  const peer = path.join(siteOf(dir), name);
  based(peer);
  theirs(peer, 'submodule', '-q', 'add', url, at);
  theirs(peer, 'commit', '-q', '-m', at);
};

/** A superproject of `lib`, checked out all the way down. */
const checkedOutLib: Seed = (dir) => {
  based(dir);
  theirs(dir, 'submodule', '-q', 'add', '../lib', 'lib');
  theirs(dir, 'commit', '-q', '-m', 'super');
  theirs(dir, 'submodule', '-q', 'update', '--init', '--recursive');
};

/** `lib` holding the submodule `in`, both checked out, every url but `lib`'s own moved. */
const nestedLib: Seed = (dir) => {
  peerHolding(dir, 'lib', PEER_URL, 'in');
  checkedOutLib(dir);
  theirs(path.join(dir, 'lib'), 'config', '-f', '.gitmodules', 'submodule.in.url', '../n.git');
};

/** `low` in `in` in `lib`, all checked out. */
const threeLevels: Seed = (dir) => {
  peerHolding(dir, 'mid', PEER_URL, 'low');
  peerHolding(dir, 'lib', '../mid', 'in');
  checkedOutLib(dir);
};
const NESTED_FILES = ['.git/modules/lib/config', '.git/modules/lib/modules/in/config'];

const leadingBack: Seed = (dir) => write(dir, 'a/.git', 'gitdir: ../.git\n');

/** `b` checked out from a module directory that is a link to the superproject's git directory. */
const moduleLeadingBack: Seed = (dir) => {
  mkdirSync(path.join(dir, '.git/modules'));
  symlinkSync('..', path.join(dir, '.git/modules/b'));
  write(dir, 'b/.git', 'gitdir: ../.git/modules/b\n');
};

/** `main` and its worktree `linked`, where `a/.git` names the git directory of `main`. */
const linkedSite = (): string => {
  const site = mkdtempSync(path.join(path.dirname(upstream), 'linked-'));
  const main = path.join(site, 'main');
  registered(main, [A]);
  theirs(main, 'config', 'submodule.active', 'a');
  theirs(main, 'worktree', 'add', '-q', '--detach', '../linked');
  write(site, 'linked/a/.git', 'gitdir: ../../main/.git\n');
  return site;
};

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule sync agreement', () => {
  agree('sync', [
    ...[
      '../sup',
      './sup',
      'sup',
      '../../sup',
      '/abs/sup',
      'http://host.example/x/sup',
      'host.example:x/sup',
    ].map((origin) => ({
      given: `the superproject cloned from ${origin}`,
      seed: relativeTo(origin),
      ...SYNC,
      exit: DONE,
    })),
    {
      given: 'the superproject cloned from ../sup and a path of two components',
      seed: relativeTo('../sup', { name: 'n', path: 'x/y' }),
      ...SYNC,
      exit: DONE,
    },
    {
      given: 'the superproject cloned from ../sup and nested submodules',
      seed: inDir(
        nestedLib,
        configured('remote.origin.url', '../sup'),
        configured('-f', '.gitmodules', 'submodule.lib.url', '../l.git'),
      ),
      ...SYNC_RECURSIVE,
      exit: DONE,
      files: NESTED_FILES,
    },
    {
      given: 'a .git file that leads to the superproject',
      seed: inDir(registeredWith(A), configured('submodule.active', 'a'), leadingBack),
      ...SYNC,
      exit: DONE,
    },
    {
      given: 'the git directory a link, and a .git file that leads there without it',
      seed: inDir(registeredWith(A), configured('submodule.active', 'a'), (dir) => {
        mkdirSync(path.join(dir, 'x'));
        renameSync(path.join(dir, '.git'), path.join(dir, 'x/.git'));
        symlinkSync('x/.git', path.join(dir, '.git'));
        write(dir, 'a/.git', 'gitdir: ../x/.git\n');
      }),
      ...SYNC,
      exit: DONE,
    },
    {
      given: 'a .git file that leads to the superproject, nested submodules asked for',
      seed: inDir(registeredWith(A), configured('submodule.active', 'a'), leadingBack),
      ...SYNC_RECURSIVE,
      exit: DONE,
    },
    {
      given:
        'two submodules, the module directory of the second a link to that of the superproject',
      seed: inDir(
        registeredWith(A, own('b')),
        configured('submodule.active', '.'),
        moduleLeadingBack,
      ),
      ...SYNC,
      exit: DONE,
    },
    {
      given:
        'a submodule of its own checked out, then one whose .git file leads to the superproject',
      seed: inDir(
        registeredWith(A, own('b')),
        configured('submodule.active', '.'),
        (dir) => theirs(dir, 'submodule', '-q', 'update', '--init', 'a'),
        (dir) => write(dir, 'b/.git', 'gitdir: ../.git\n'),
      ),
      ...SYNC,
      exit: DONE,
      files: ['.git/modules/a/config'],
    },
    {
      given: 'a nested submodule whose .git file leads to the superproject',
      seed: inDir(nestedLib, configured('remote.origin.url', '../sup'), (dir) =>
        write(dir, 'lib/in/.git', 'gitdir: ../../.git\n'),
      ),
      ...SYNC_RECURSIVE,
      exit: DONE,
      files: NESTED_FILES,
    },
    {
      given: 'an active that is no boolean',
      seed: inDir(updatedWith(A), configured('submodule.a.active', 'zz')),
      ...SYNC,
      exit: FATAL,
      refusal: badActive,
    },
    {
      given: 'neither submodule.active nor the url with a value',
      seed: inDir(
        registeredWith(A),
        configLines(`[submodule]\n\tactive\n[submodule "a"]\n${VALUELESS_URL}`),
      ),
      ...SYNC,
      exit: FATAL,
      refusal: missing('submodule.a.url'),
    },
    {
      given: 'an update mode git refuses',
      seed: inDir(updatedWith(A), gitmodules(`${ROW_A}\tupdate = !x\n`)),
      ...SYNC,
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
  ]);
});

/** `a` carries its repository, and `at` says what its `worktrees` directory holds. */
const embeddedHolding = (at: Seed): Seed => inDir(embeddedA, at);

const linkedWorktree: Seed = (dir) => {
  theirs(path.join(dir, 'a'), 'worktree', 'add', '-q', '../../awt');
};
const lockedWorktree: Seed = (dir) => {
  linkedWorktree(dir);
  theirs(path.join(dir, 'a'), 'worktree', 'lock', '../../awt');
};
const goneWorktree: Seed = (dir) => {
  linkedWorktree(dir);
  rmSync(path.join(siteOf(dir), 'awt'), { recursive: true });
};
const emptyWorktrees: Seed = (dir) => mkdirSync(path.join(dir, 'a/.git/worktrees'));
const strayWorktreesFile: Seed = (dir) => {
  emptyWorktrees(dir);
  write(dir, 'a/.git/worktrees/x', '');
};

const withWorktrees = { code: 'SUBMODULE_HAS_WORKTREES', path: 'a' };
const HOLDING_WORKTREES = [
  { given: 'a linked worktree', at: linkedWorktree },
  { given: 'a locked linked worktree', at: lockedWorktree },
  { given: 'a linked worktree whose directory is gone', at: goneWorktree },
  { given: 'a file among its worktrees', at: strayWorktreesFile },
].map(({ given, at }) => ({
  given: `a repository of its own with ${given}`,
  seed: embeddedHolding(at),
  exit: FATAL,
  refusal: withWorktrees,
}));
/** `a/.git` a link to its module directory, which another worktree uses too. */
const LINKED_TO_MODULE = {
  given: 'a .git that is a link to the module directory, with a linked worktree',
  seed: inDir(
    updatedWith(A),
    (dir) => {
      rmSync(path.join(dir, 'a/.git'));
      symlinkSync('../.git/modules/a', path.join(dir, 'a/.git'));
    },
    linkedWorktree,
  ),
  exit: DONE,
};
const NO_WORKTREES = {
  given: 'a repository of its own with an empty worktrees directory',
  seed: embeddedHolding(emptyWorktrees),
  exit: DONE,
};

const skipWorktree: Seed = (dir) => {
  theirs(dir, 'update-index', '--skip-worktree', 'a');
};

/** The gitlink at `a` as two or three conflict stages, or a file on our side of them. */
const conflicted =
  (...stages: ReadonlyArray<1 | 2 | 3>): Seed =>
  (dir) => {
    const id = theirs(dir, 'rev-parse', ':a').trim();
    theirs(dir, 'update-index', '--force-remove', 'a');
    const lines = stages.map((stage) => `160000 ${id} ${stage}\ta\n`).join('');
    runGit(['-C', dir, 'update-index', '--index-info'], { input: lines });
  };

/** `k` edited, and left unmerged by a conflict on both sides. */
const conflictedFile: Seed = (dir) => {
  const id = theirs(dir, 'rev-parse', ':k').trim();
  theirs(dir, 'update-index', '--force-remove', 'k');
  const lines = [2, 3].map((stage) => `100644 ${id} ${stage}\tk\n`).join('');
  runGit(['-C', dir, 'update-index', '--index-info'], { input: lines });
  write(dir, 'k', 'edited\n');
};

const modified = (at: string) => ({ code: 'SUBMODULE_HAS_MODIFICATIONS', path: at });

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule deinit agreement', () => {
  agree('deinit', [
    ...HOLDING_WORKTREES.map((held) => ({ ...held, ...deinit('a') })),
    ...[NO_WORKTREES].map((held) => ({ ...held, ...deinit('a') })),
    {
      given: 'a gitlink marked skip-worktree',
      seed: inDir(updatedWith(A), skipWorktree),
      ...deinit('a'),
      exit: FATAL,
      refusal: modified('a'),
    },
    {
      given: 'a gitlink outside the sparse patterns',
      seed: inDir(updatedWith(A), (dir) => {
        theirs(dir, 'config', 'core.sparseCheckout', 'true');
        write(dir, '.git/info/sparse-checkout', '/k\n');
      }),
      ...deinit('a'),
      exit: FATAL,
      refusal: modified('a'),
    },
    {
      given: 'a path that is a pattern over another submodule with an edit',
      seed: inDir(updatedWith({ name: 'n', path: 'a*' }, own('ab')), (dir) =>
        write(dir, 'ab/a', 'edited\n'),
      ),
      ...deinit('a*'),
      args: submodule('deinit', '--', ':(literal)a*'),
      exit: FATAL,
      refusal: modified('a*'),
    },
    {
      given: 'a gitlink of the base and of their side with an edit',
      seed: inDir(updatedWith(A), conflicted(1, 3), (dir) => write(dir, 'a/a', 'edited\n')),
      ...deinit('a'),
      exit: DONE,
    },
    {
      given: 'a path that is a pattern over an unmerged file with an edit',
      seed: inDir(updatedWith({ name: 'n', path: 'k*' }), conflictedFile),
      ...deinit('k*'),
      args: submodule('deinit', '--', ':(literal)k*'),
      exit: DONE,
    },
    {
      given: 'a path that is a pattern over a tracked file with an edit',
      seed: inDir(updatedWith({ name: 'n', path: 'k*' }), (dir) => write(dir, 'k', 'edited\n')),
      ...deinit('k*'),
      args: submodule('deinit', '--', ':(literal)k*'),
      exit: FATAL,
      refusal: modified('k*'),
    },
    {
      given: 'a path that opens as an exclusion does and a tracked file with an edit',
      seed: inDir(updatedWith({ name: 'n', path: '!k*' }), (dir) => write(dir, 'k', 'edited\n')),
      ...deinit('!k*'),
      args: submodule('deinit', '--', ':(literal)!k*'),
      exit: DONE,
    },
    {
      given: 'an update mode git refuses',
      seed: inDir(updatedWith(A), gitmodules(`${ROW_A}\tupdate = !x\n`)),
      ...deinit('a'),
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
  ]);

  agree('deinit with force', [
    ...HOLDING_WORKTREES.map((held) => ({ ...held, ...deinit('a', { force: true }) })),
    { ...LINKED_TO_MODULE, ...deinit('a', { force: true }) },
    {
      given: 'an update mode git refuses',
      seed: inDir(updatedWith(A), gitmodules(`${ROW_A}\tupdate = !x\n`)),
      ...deinit('a', { force: true }),
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
    {
      given: 'a gitlink marked skip-worktree',
      seed: inDir(updatedWith(A), skipWorktree),
      ...deinit('a', { force: true }),
      exit: DONE,
    },
  ]);
});

const executableGitmodules: Seed = (dir) => {
  chmodSync(path.join(dir, '.gitmodules'), 0o755);
  committed(dir);
};
const carriageReturnGitmodules: Seed = (dir) => {
  const text = readFileSync(path.join(dir, '.gitmodules'), 'utf8');
  theirs(dir, 'config', 'core.autocrlf', 'input');
  write(dir, '.gitmodules', text.replaceAll('\n', '\r\n'));
};

const stagedByGit: Seed = (dir) => {
  theirs(dir, 'add', '.gitmodules');
};

/** `.gitmodules` a link to a file with the bytes the index holds. */
const linkedGitmodules: Seed = (dir) => {
  renameSync(path.join(dir, '.gitmodules'), path.join(dir, 'held'));
  symlinkSync('held', path.join(dir, '.gitmodules'));
};

const gitmodulesAsADirectory: Seed = (dir) => {
  rmSync(path.join(dir, '.gitmodules'));
  mkdirSync(path.join(dir, '.gitmodules'));
};

/** `.gitmodules` edited on disk under a skip-worktree entry: git takes it as up to date. */
const editedUnderSkipWorktree: Seed = (dir) => {
  theirs(dir, 'update-index', '--skip-worktree', '.gitmodules');
  const text = readFileSync(path.join(dir, '.gitmodules'), 'utf8');
  write(dir, '.gitmodules', `${text}# edited\n`);
};

describe.skipIf(!GIT_AVAILABLE || !POSIX)('rm of a submodule agreement', () => {
  const refusedMode: Seed = inDir(gitmodules(`${ROW_A}\tupdate = !x\n`), committed);

  agree('rm', [
    ...HOLDING_WORKTREES.map((held) => ({ ...held, ...RM_A })),
    ...[NO_WORKTREES].map((held) => ({ ...held, ...RM_A })),
    {
      ...LINKED_TO_MODULE,
      args: ['rm', '-q', '-f', 'a'],
      call: (ctx) => rm(ctx, ['a'], { force: true }),
    },
    {
      given: 'a committed update mode git refuses, the file gone and taken as unchanged',
      seed: inDir(updatedWith(A), refusedMode, (dir) => {
        theirs(dir, 'update-index', '--assume-unchanged', '.gitmodules');
        rmSync(path.join(dir, '.gitmodules'));
      }),
      ...RM_A,
      exit: DONE,
    },
    {
      given: 'an update mode git refuses',
      seed: inDir(updatedWith(A), refusedMode),
      ...RM_A,
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
    {
      given: 'a repository of its own and an update mode git refuses',
      seed: inDir(embeddedA, refusedMode),
      ...RM_A,
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
    {
      given: 'two names for one path',
      seed: inDir(updatedWith(A), gitmodules(`${ROW_A}${row('b', 'a')}`), committed),
      ...RM_A,
      exit: DONE,
    },
    {
      given: 'an executable .gitmodules',
      seed: inDir(updatedWith(A), executableGitmodules),
      ...RM_A,
      exit: DONE,
    },
    {
      given: '.gitmodules with CRLF line ends under core.autocrlf = input',
      seed: inDir(updatedWith(A, own('b')), carriageReturnGitmodules, stagedByGit),
      ...RM_A,
      exit: DONE,
    },
    {
      given: 'a link over the tracked .gitmodules',
      seed: inDir(updatedWith(A), linkedGitmodules),
      ...RM_A,
      exit: FATAL,
      refusal: { code: 'GITMODULES_NOT_STAGED' },
    },
    {
      given: 'a directory in place of the tracked .gitmodules',
      seed: inDir(updatedWith(A), gitmodulesAsADirectory),
      ...RM_A,
      exit: FATAL,
      refusal: { code: 'GITMODULES_NOT_STAGED' },
    },
    {
      given: 'an edited .gitmodules under a skip-worktree entry',
      seed: inDir(updatedWith(A), editedUnderSkipWorktree),
      ...RM_A,
      exit: DONE,
    },
  ]);
});

/** A file at the path of a submodule or at its parent, every url of `.gitmodules` moved. */
const FILE_ABOVE_DOT_GIT = [
  { given: 'a file at the path of the submodule', at: 'a', file: 'a' },
  { given: 'a file at the parent of the path', at: 'x/a', file: 'x' },
].map(({ given, at, file }) => ({
  given,
  at,
  seed: inDir(updatedWith({ name: 'n', path: at }, own('b')), (dir) => {
    renameSync(path.join(dir, file), path.join(siteOf(dir), 'moved'));
    write(dir, file, 'mine\n');
  }),
}));
const movedUrls: Seed = (dir) =>
  gitmodules(readFileSync(path.join(dir, '.gitmodules'), 'utf8').replaceAll('/up/', '/elsewhere/'))(
    dir,
  );

/** `a/.git` a link that ends beneath the tracked file `k`. */
const dotGitBeneathFile: Seed = inDir(updatedWith(A, own('b')), (dir) => {
  rmSync(path.join(dir, 'a/.git'));
  symlinkSync('../k/x', path.join(dir, 'a/.git'));
});

/** `a/.git` a file that names a repository beneath the tracked file `k`. */
const gitfileBeneathFile: Seed = inDir(updatedWith(A, own('b')), (dir) =>
  write(dir, 'a/.git', 'gitdir: ../k/x\n'),
);

/** The module directory a link that ends beneath the tracked file `k`. */
const moduleBeneathFile: Seed = inDir(updatedWith(A, own('b')), (dir) => {
  renameSync(path.join(dir, '.git/modules/a'), path.join(siteOf(dir), 'moved'));
  symlinkSync('../../k/x', path.join(dir, '.git/modules/a'));
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule beneath a file agreement', () => {
  for (const [when, command] of [
    ['sync', SYNC],
    ['list', LIST],
    ['status', STATUS],
    ['update', UPDATE],
    ['deinit', deinit('a')],
    ['rm', RM_A],
    ['add', { args: ['add', '--', 'a'], call: (ctx: Context) => stagePaths(ctx, ['a']) }],
  ] as const) {
    agree(when, [
      {
        given: 'a .git file that names a repository beneath a file',
        seed: gitfileBeneathFile,
        ...command,
        exit: FATAL,
        refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'a/.git' },
      },
    ]);
  }
  agree('deinit with force', [
    {
      given: 'a module directory that links beneath a file',
      seed: moduleBeneathFile,
      ...deinit('a', { force: true }),
      exit: DONE,
    },
  ]);
  for (const [when, command, exit, refusal] of [
    ['sync', SYNC, DONE],
    ['list', LIST, DONE],
    ['status', STATUS, DONE],
    ['deinit with force', deinit('a', { force: true }), DONE],
    ['deinit', deinit('a'), FATAL, modified('a')],
    ['update', UPDATE, FATAL, { code: 'NOT_A_REPOSITORY', path: 'a/.git' }],
  ] as const) {
    agree(when, [
      {
        given: 'a .git that links beneath a file',
        seed: dotGitBeneathFile,
        ...command,
        exit,
        ...(refusal === undefined ? {} : { refusal }),
      },
    ]);
  }
  for (const { given, at, seed } of FILE_ABOVE_DOT_GIT) {
    for (const [when, command, exit, code] of [
      ['sync', SYNC, DONE],
      ['sync --recursive', SYNC_RECURSIVE, DONE],
      ['list', LIST, DONE],
      ['list --recursive', LIST_RECURSIVE, DONE],
      ['deinit', deinit(at), DONE],
      ['deinit with force', deinit(at, { force: true }), DONE],
      ['update', UPDATE, 1, at === 'a' ? 'FILE_EXISTS' : 'NOT_A_DIRECTORY'],
    ] as const) {
      const refusal = code === undefined ? {} : { refusal: expect.objectContaining({ code }) };
      agree(when, [
        {
          given,
          seed: inDir(seed, movedUrls),
          ...command,
          exit,
          files: ['.git/modules/b/config'],
          ...refusal,
        },
      ]);
    }
    const paths: Command = { args: ['add', '--', at], call: (ctx) => stagePaths(ctx, [at]) };
    agree('status', [{ given, seed, ...STATUS, exit: DONE }]);
    agree('add', [{ given, seed, ...paths, exit: DONE }]);
  }
});

/** What stands at `.git/modules/a` and is no repository. */
const MODULE_DIRECTORIES: ReadonlyArray<{ readonly given: string; readonly at: Seed }> = [
  { given: 'an empty directory', at: (dir) => mkdirSync(path.join(dir, '.git/modules/a')) },
  {
    given: 'a directory holding a config',
    at: (dir) => write(dir, '.git/modules/a/config', '[core]\n\tbare = false\n'),
  },
  {
    given: 'a link to an empty directory',
    at: (dir) => {
      mkdirSync(path.join(dir, '.git/modules/ax'));
      symlinkSync('ax', path.join(dir, '.git/modules/a'));
    },
  },
];
const MODULE_FILES: ReadonlyArray<{
  readonly given: string;
  readonly at: Seed;
  readonly code: string;
}> = [
  { given: 'a file', code: 'NOT_A_DIRECTORY', at: (dir) => write(dir, '.git/modules/a', 'mine\n') },
  {
    given: 'a link that leads nowhere',
    code: 'FILE_NOT_FOUND',
    at: (dir) => symlinkSync('nowhere', path.join(dir, '.git/modules/a')),
  },
];

const modulesDirectory: Seed = (dir) =>
  mkdirSync(path.join(dir, '.git/modules'), { recursive: true });

/** `a/b` checked out at `1` with a commit of its own. */
const ownWorkBelow: Seed = inDir(updatedWith({ name: 'a/b', path: '1' }), (dir) => {
  const one = path.join(dir, '1');
  theirs(
    one,
    '-c',
    'user.name=A',
    '-c',
    'user.email=a@x',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'own',
  );
  theirs(one, 'branch', 'own');
});

/** {@link ownWorkBelow}, then a row and a gitlink for `a` at `2`. */
const nameAboveModule: Seed = inDir(ownWorkBelow, (dir) => {
  const id = theirs(dir, 'rev-parse', ':1').trim();
  theirs(dir, 'update-index', '--add', '--cacheinfo', `160000,${id},2`);
  appendFileSync(
    path.join(dir, '.gitmodules'),
    '[submodule "a"]\n\tpath = 2\n\turl = http://127.0.0.1:1/nothing.git\n',
  );
});
const MODULE_BELOW = [
  '.git/modules/a/b/HEAD',
  '.git/modules/a/b/config',
  '.git/modules/a/b/refs/heads/own',
];

const modulePresent = { code: 'FILE_EXISTS', path: '.git/modules/a' };

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule module directory agreement', () => {
  agree('update --init', [
    ...MODULE_DIRECTORIES.map(({ given, at }) => ({
      given: `${given} where the module goes`,
      seed: inDir(registeredWith(A), modulesDirectory, at),
      ...UPDATE_INIT,
      exit: FATAL,
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'a/.git' },
      files: ['.git/modules/a/config'],
    })),
    ...MODULE_FILES.map(({ given, at, code }) => ({
      given: `${given} where the module goes`,
      seed: inDir(registeredWith(A), modulesDirectory, at),
      ...UPDATE_INIT,
      exit: 1,
      refusal: expect.objectContaining({ code }),
    })),
    {
      given: 'a module below the name, with a commit of its own',
      seed: nameAboveModule,
      ...UPDATE_INIT,
      exit: FATAL,
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: '2/.git' },
      files: ['.git/modules/a/config', ...MODULE_BELOW],
    },
  ]);
  agree('add', [
    ...MODULE_DIRECTORIES.map(({ given, at }) => ({
      given: `${given} where the module goes`,
      seed: inDir(based, modulesDirectory, at),
      ...add('a'),
      exit: FATAL,
      refusal: modulePresent,
    })),
    ...MODULE_FILES.map(({ given, at, code }) => ({
      given: `${given} where the module goes`,
      seed: inDir(based, modulesDirectory, at),
      ...add('a'),
      exit: FATAL,
      refusal: expect.objectContaining({ code }),
    })),
    {
      given: 'a module that is there, its submodule at another path',
      seed: updatedWith({ name: 'n', path: '1' }),
      ...add('z', { name: 'n' }),
      exit: FATAL,
      refusal: {
        code: 'INVALID_OPTION',
        option: 'submodule.add.name',
        reason: "'n' already used for path '1'",
      },
    },
    {
      given: 'a module below the name, with a commit of its own',
      seed: ownWorkBelow,
      ...add('z', { name: 'a' }),
      exit: FATAL,
      refusal: modulePresent,
      files: MODULE_BELOW,
    },
  ]);
});

/** `a`, `b` and `c`, registered by git's `init` and never cloned, then `change`. */
const trioInitialised = (change: Seed): Seed =>
  inDir(registeredWith(A, own('b'), own('c')), (dir) => theirs(dir, 'submodule', 'init'), change);

const withoutRowOf =
  (name: string): Seed =>
  (dir) =>
    theirs(dir, 'config', '-f', '.gitmodules', '--remove-section', `submodule.${name}`);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule update over several agreement', () => {
  agree('update', [
    {
      given: 'the second of three with an update without a value',
      seed: trioInitialised(configLines('[submodule "b"]\n\tupdate\n')),
      ...UPDATE,
      exit: FATAL,
      refusal: missing('submodule.b.update'),
    },
    {
      given: 'the second of three active and without any url',
      seed: trioInitialised(
        inDir(
          configured('--unset', 'submodule.b.url'),
          configured('-f', '.gitmodules', '--unset', 'submodule.b.url'),
        ),
      ),
      ...UPDATE,
      exit: FATAL,
      refusal: {
        code: 'INVALID_OPTION',
        option: 'submodule.b.url',
        reason: 'no url in .gitmodules',
      },
    },
    {
      given: 'the second of three inactive with an update mode git has none of',
      seed: trioInitialised(
        inDir(configured('submodule.b.active', 'false'), configured('submodule.b.update', 'bogus')),
      ),
      ...UPDATE,
      exit: DONE,
    },
    {
      given: 'another recorded work tree and a pin the checkout lacks',
      seed: inDir(
        updatedWith(A),
        configured('-f', '.git/modules/a/config', 'core.worktree', '../../../elsewhere'),
        configured('-f', '.git/modules/a/config', 'remote.origin.url', '/nowhere'),
        (dir) => theirs(dir, 'update-index', '--cacheinfo', `160000,${'f'.repeat(40)},a`),
      ),
      ...UPDATE,
      exit: FATAL,
      refusal: { code: 'OBJECT_NOT_FOUND', id: 'f'.repeat(40) },
      files: ['.git/modules/a/config'],
    },
  ]);
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule rows left alone agreement', () => {
  agree('sync', [
    {
      given: 'nested submodules below a deactivated one',
      seed: inDir(nestedLib, configured('submodule.lib.active', 'false')),
      ...SYNC_RECURSIVE,
      exit: DONE,
      files: ['.git/modules/lib/modules/in/config'],
    },
    {
      given: 'nested submodules below one without a row',
      seed: inDir(nestedLib, withoutRowOf('lib')),
      ...SYNC_RECURSIVE,
      exit: DONE,
      files: ['.git/modules/lib/modules/in/config'],
    },
  ]);
  agree('add', [
    {
      given: 'a repository two parts up the name',
      seed: updatedWith({ name: 'a/b', path: '1' }),
      ...add('z', { name: 'a/b/c' }),
      exit: FATAL,
      refusal: { code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b/c', inside: 'a/b' },
    },
  ]);
  agree('deinit', [
    {
      given: 'a file where the directory above the path was',
      seed: inDir(updatedWith({ name: 'p', path: 'q/p' }), (dir) => {
        rmSync(path.join(dir, 'q'), { recursive: true });
        write(dir, 'q', 'mine\n');
      }),
      ...deinit('q/p'),
      exit: DONE,
    },
    {
      given: 'a gitlink without a row and a link at its path',
      seed: inDir(registeredWith(A, own('n')), withoutRowOf('n'), (dir) => {
        rmSync(path.join(dir, 'n'), { recursive: true, force: true });
        symlinkSync('nowhere', path.join(dir, 'n'));
      }),
      ...deinit('n'),
      exit: FATAL,
      refusal: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'n' },
    },
  ]);
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule list agreement', () => {
  agree('list', [
    {
      given: 'a committed update mode git refuses',
      seed: inDir(updatedWith(A), gitmodules(`${ROW_A}\tupdate = zz\n`), committed),
      ...LIST,
      exit: FATAL,
      refusal: badMode('a', 'zz'),
    },
    {
      given: 'a link at the path and an update mode git refuses',
      seed: inDir(registeredWith(A), gitmodules(`${ROW_A}\tupdate = !x\n`), (dir) => {
        rmSync(path.join(dir, 'a'), { recursive: true, force: true });
        symlinkSync('k', path.join(dir, 'a'));
      }),
      ...LIST,
      exit: FATAL,
      refusal: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'a' },
    },
    {
      given: 'a .git file that is none and an update mode git refuses',
      seed: inDir(updatedWith(A), gitmodules(`${ROW_A}\tupdate = !x\n`), (dir) =>
        write(dir, 'a/.git', 'zz\n'),
      ),
      ...LIST,
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
    {
      given: 'an active that is no boolean',
      seed: inDir(updatedWith(A), configured('submodule.a.active', 'zz')),
      ...LIST,
      exit: FATAL,
      refusal: badActive,
    },
  ]);
});

const unstaged =
  (at: string, below = ''): Seed =>
  (dir) =>
    theirs(path.join(dir, below), 'update-index', '--force-remove', at);
const urlMissingIn =
  (at: string): Seed =>
  (dir) =>
    appendFileSync(path.join(dir, at), `[submodule "z"]\n${VALUELESS_URL}`);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule list reading .gitmodules agreement', () => {
  const nestedMissing = urlMissingIn('lib/.gitmodules');
  agree('list --recursive', [
    {
      given: 'a url without a value and no gitlink in the index',
      seed: inDir(nestedLib, unstaged('lib'), urlMissingIn('.gitmodules')),
      ...LIST_RECURSIVE,
      exit: DONE,
    },
    {
      given: 'a url without a value one level down',
      seed: inDir(nestedLib, nestedMissing),
      ...LIST_RECURSIVE,
      exit: FATAL,
      refusal: missing('submodule.z.url'),
    },
    {
      given: 'a url without a value two levels down',
      seed: inDir(threeLevels, urlMissingIn('lib/in/.gitmodules')),
      ...LIST_RECURSIVE,
      exit: FATAL,
      refusal: missing('submodule.z.url'),
    },
    {
      given: 'a url without a value one level down, where no gitlink is left',
      seed: inDir(nestedLib, unstaged('in', 'lib'), nestedMissing),
      ...LIST_RECURSIVE,
      exit: DONE,
    },
    {
      given: 'a url without a value one level down a submodule that left the index',
      seed: inDir(nestedLib, unstaged('lib'), nestedMissing),
      ...LIST_RECURSIVE,
      exit: DONE,
    },
  ]);
  agree('list', [
    {
      given: 'a url without a value, one gitlink gone from the index and one left',
      seed: inDir(updatedWith(A, own('b')), unstaged('a'), urlMissingIn('.gitmodules')),
      ...LIST,
      exit: FATAL,
      refusal: missing('submodule.z.url'),
    },
  ]);
});

const invalidPath = { code: 'INVALID_INDEX_ENTRY', offset: -1, reason: expect.any(String) };

/** What stands at a path below a `.git`, read as a path of the superproject's index. */
const DOT_GIT_PATHS = [
  { at: '.git/hooks/x', folded: true, exit: DONE },
  { at: '.git/hooks/x', folded: false, exit: DONE },
  { at: 's/.git/x', folded: true, exit: DONE },
  { at: 's/.git', folded: false, exit: DONE },
  { at: '.GIT/zz', folded: true, exit: DONE },
  { at: 's/.Git/zz', folded: true, exit: DONE },
  { at: '.GIT/zz', folded: false, exit: FATAL, refusal: invalidPath },
  { at: 's/.Git/zz', folded: false, exit: FATAL, refusal: invalidPath },
  { at: 'git~1/x', folded: true, exit: FATAL, refusal: invalidPath },
  { at: 'GIT~1/x', folded: true, exit: FATAL, refusal: invalidPath },
  { at: 'x/git~1', folded: false, exit: FATAL, refusal: invalidPath },
  { at: '.git\u200c/x', folded: true, exit: FATAL, refusal: invalidPath },
  { at: '.git /x', folded: true, exit: FATAL, refusal: invalidPath },
  { at: '.git./x', folded: false, exit: FATAL, refusal: invalidPath },
  { at: '.git::$INDEX_ALLOCATION/x', folded: true, exit: FATAL, refusal: invalidPath },
].map(({ at, folded, ...outcome }) => ({
  given: `the path ${JSON.stringify(at)} and core.ignorecase = ${folded}`,
  seed: inDir(
    based,
    configured('core.ignorecase', String(folded)),
    configured('core.protectHFS', 'true'),
  ),
  ...add(at, { name: 'q' }),
  ...outcome,
}));

const besideB = (change: Seed): Seed => inDir(updatedWith(own('b')), change);

const REFUSED_WITHOUT_VALUE = ['path', 'url', 'update', 'branch', 'ignore'];
const READ_WITHOUT_VALUE = ['shallow', 'fetchRecurseSubmodules'];
const URL_OF_B_MISSING = `${ROW_A}[submodule "b"]\n${VALUELESS_URL}`;

/** `.gitmodules` recorded with `text` and gone from the work tree. */
const onlyRecorded = (text: string): Seed =>
  inDir(gitmodules(text), committed, (dir) => rmSync(path.join(dir, '.gitmodules')));

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule .gitmodules keys without a value', () => {
  agree('init', [
    ...REFUSED_WITHOUT_VALUE.map((key) => ({
      given: `${key} without a value, then with one`,
      seed: inDir(
        registeredWith(A),
        gitmodules(`[submodule "a"]\n\t${key.toUpperCase()}\n${ROW_A}`),
      ),
      ...INIT,
      exit: FATAL,
      refusal: missing(`submodule.a.${key}`),
    })),
    ...READ_WITHOUT_VALUE.map((key) => ({
      given: `${key} without a value`,
      seed: inDir(registeredWith(A), gitmodules(`${ROW_A}\t${key}\n`)),
      ...INIT,
      exit: DONE,
    })),
    {
      given: 'a url without a value under a name git drops',
      seed: inDir(
        registeredWith(A),
        gitmodules(`${ROW_A}[submodule "../x"]\n${VALUELESS_URL}[submodule]\n${VALUELESS_URL}`),
      ),
      ...INIT,
      exit: DONE,
    },
    {
      given: 'an update mode git refuses, then a url without a value',
      seed: inDir(registeredWith(A), gitmodules(`${ROW_A}\tupdate = !x\n${VALUELESS_URL}`)),
      ...INIT,
      exit: FATAL,
      refusal: badMode('a', '!x'),
    },
    {
      given: 'a url without a value, then an update mode git refuses',
      seed: inDir(registeredWith(A), gitmodules(`${ROW_A}${VALUELESS_URL}\tupdate = !x\n`)),
      ...INIT,
      exit: FATAL,
      refusal: missing('submodule.a.url'),
    },
    {
      given: 'a url without a value and no gitlink',
      seed: inDir(based, gitmodules(URL_OF_B_MISSING)),
      ...INIT,
      exit: DONE,
    },
    {
      given: 'a recorded url without a value after the row, the file gone',
      seed: inDir(registeredWith(A), onlyRecorded(URL_OF_B_MISSING)),
      ...INIT,
      exit: DONE,
    },
    {
      given: 'a recorded branch without a value before the row, the file gone',
      seed: inDir(registeredWith(A), onlyRecorded(`[submodule "b"]\n\tbranch\n${ROW_A}`)),
      ...INIT,
      exit: FATAL,
      refusal: { code: 'SUBMODULE_NAME_NOT_FOUND', path: 'a' },
    },
  ]);
  for (const [when, command] of [
    ['update', UPDATE],
    ['sync', SYNC],
    ['deinit', deinit('a')],
    ['deinit with force', deinit('a', { force: true })],
    ['list', LIST],
    ['status', STATUS],
  ] as const) {
    agree(when, [
      {
        given: 'a url without a value in the row of another submodule',
        seed: inDir(updatedWith(A), gitmodules(URL_OF_B_MISSING)),
        ...command,
        exit: FATAL,
        refusal: missing('submodule.b.url'),
      },
      {
        given: 'a recorded url without a value after the row, the file gone',
        seed: inDir(updatedWith(A), onlyRecorded(URL_OF_B_MISSING)),
        ...command,
        exit: DONE,
      },
    ]);
  }
  agree('list', [
    {
      given: 'a recorded url without a value and a file that gives one',
      seed: inDir(updatedWith(A), gitmodules(URL_OF_B_MISSING), committed, gitmodules(ROW_A)),
      ...LIST,
      exit: DONE,
    },
  ]);
  agree('update', [
    {
      given: 'a url without a value and no gitlink',
      seed: inDir(based, gitmodules(URL_OF_B_MISSING)),
      ...UPDATE,
      exit: DONE,
    },
  ]);
  agree('rebase', [
    {
      given: 'a staged gitlink and a url without a value in the row of another submodule',
      seed: inDir(updatedWith(A), gitmodules(URL_OF_B_MISSING), committed, (dir) =>
        theirs(dir, 'update-index', '--cacheinfo', `160000,${SECOND},a`),
      ),
      args: ['rebase', '-q', 'HEAD'],
      call: (ctx) => rebaseRun(ctx, { upstream: 'HEAD' }),
      exit: FATAL,
      refusal: missing('submodule.b.url'),
    },
  ]);
  agree('add', [
    {
      given: 'a url without a value in the row of another submodule',
      seed: inDir(updatedWith(A), gitmodules(URL_OF_B_MISSING)),
      ...add('z'),
      exit: FATAL,
      refusal: missing('submodule.b.url'),
    },
  ]);
  agree('rm', [
    {
      given: 'a url without a value in the row of another submodule',
      seed: inDir(updatedWith(A), gitmodules(URL_OF_B_MISSING), committed),
      ...RM_A,
      exit: FATAL,
      refusal: missing('submodule.b.url'),
    },
    {
      given: 'a repository of its own and a url without a value elsewhere',
      seed: inDir(embeddedA, gitmodules(URL_OF_B_MISSING), committed),
      ...RM_A,
      exit: FATAL,
      refusal: missing('submodule.b.url'),
    },
    {
      given: 'a recorded url without a value after the row, the file gone',
      seed: inDir(updatedWith(A), onlyRecorded(URL_OF_B_MISSING), (dir) =>
        theirs(dir, 'update-index', '--assume-unchanged', '.gitmodules'),
      ),
      ...RM_A,
      exit: DONE,
    },
  ]);
});

/** A commit `o` beside the one that gives a url of `.gitmodules` no value. */
const beside: Seed = (dir) => {
  theirs(dir, 'branch', 'o', 'HEAD~1');
  theirs(dir, 'checkout', '-q', 'o');
  write(dir, 'beside', 'o\n');
  theirs(dir, 'add', 'beside');
  theirs(dir, 'commit', '-q', '-m', 'beside');
  theirs(dir, 'checkout', '-q', '-');
};

const EDITED = 'edited';

/** A tracked file with a local change. */
const editing =
  (...steps: ReadonlyArray<Seed>): Seed =>
  (dir) => {
    write(dir, EDITED, '1\n');
    theirs(dir, 'add', EDITED);
    theirs(dir, 'commit', '-q', '-m', EDITED);
    inDir(...steps)(dir);
    write(dir, EDITED, '2\n');
  };

const PUSH: Command = { args: ['stash', 'push', '-q'], call: (ctx) => stashPush(ctx) };
const REBASE_AUTOSTASH: Command = {
  args: ['rebase', '-q', '--autostash', 'o'],
  call: (ctx) => rebaseRun(ctx, { upstream: 'o', autostash: true }),
};
const MERGE_AUTOSTASH: Command = {
  args: ['merge', '-q', '--autostash', '--no-edit', 'o'],
  call: (ctx) => mergeRun(ctx, { rev: 'o', autostash: true }),
};

describe.skipIf(!GIT_AVAILABLE || !POSIX)('stash over .gitmodules keys without a value', () => {
  const broken = inDir(gitmodules(URL_OF_B_MISSING), (dir) => theirs(dir, 'add', '.gitmodules'));
  const recorded = inDir(broken, committed);
  for (const [when, command] of [
    ['stash push', PUSH],
    ['rebase with autostash', REBASE_AUTOSTASH],
    ['merge with autostash', MERGE_AUTOSTASH],
  ] as const) {
    agree(when, [
      {
        given: 'a local change, a gitlink and a url without a value',
        seed: inDir(updatedWith(A), editing(recorded, beside)),
        ...command,
        exit: FATAL,
        refusal: missing('submodule.b.url'),
        files: [EDITED],
      },
    ]);
  }
  agree('stash push', [
    {
      given: 'no local change, a gitlink and a url without a value',
      seed: inDir(updatedWith(A), recorded),
      ...PUSH,
      exit: FATAL,
      refusal: missing('submodule.b.url'),
    },
    {
      given: 'a local change and a url without a value, no gitlink',
      seed: inDir(based, editing(recorded)),
      ...PUSH,
      exit: DONE,
      files: [EDITED],
    },
  ]);
  agree('rebase with autostash', [
    {
      given: 'no local change, a gitlink and a url without a value',
      seed: inDir(updatedWith(A), recorded, beside),
      ...REBASE_AUTOSTASH,
      exit: DONE,
    },
  ]);
});

/** `m` takes `p`, `n` takes it after, then `m` moves to `q`: git finds no name at `p`. */
describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule sync in a linked worktree', () => {
  describe('Given a .git file that leads to the main git directory', () => {
    describe('When sync runs in the linked worktree', () => {
      it(
        'Then both tools leave the same main config',
        async () => {
          // Arrange
          const [theirSite, ourSite] = [linkedSite(), linkedSite()];
          const repo = await openRepository({ cwd: path.join(ourSite, 'linked') });
          const sut = repo.submodule.sync;

          // Act
          const result = await sut();
          await repo.dispose();

          // Assert
          const git = spawnGit(path.join(theirSite, 'linked'), SYNC.args);
          const mainConfig = (site: string) =>
            readFileSync(path.join(site, 'main/.git/config'), 'utf8');
          expect(git.exitCode).toBe(DONE);
          expect(result.entries.map(({ syncedRemote }) => syncedRemote)).toEqual([true]);
          expect(mainConfig(ourSite)).toBe(mainConfig(theirSite));
          expect(mainConfig(ourSite)).toContain(PEER_URL);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const PATH_LEFT = `${row('m', 'p')}${row('n', 'p')}${row('m', 'q')}`;

/** On `side`, a commit that moves the gitlink `p` and gives `.gitmodules` other rows; `main` has dropped the file. */
const movedWithRows =
  (rows: string): Seed =>
  (dir) => {
    registered(dir, [{ name: 'z', path: 'p' }]);
    theirs(dir, 'checkout', '-q', '-b', 'side');
    write(dir, '.gitmodules', rows);
    theirs(dir, 'add', '.gitmodules');
    theirs(dir, 'update-index', '--cacheinfo', `160000,${SECOND},p`);
    theirs(dir, 'commit', '-q', '-m', 'moved');
    theirs(dir, 'checkout', '-q', 'main');
    theirs(dir, 'rm', '-q', '.gitmodules');
    theirs(dir, 'commit', '-q', '-m', 'dropped');
    theirs(dir, 'checkout', '-q', 'side');
  };

/** `a/.git` a link to itself. */
const dotGitLoops: Seed = inDir(updatedWith(A, own('b')), (dir) => {
  rmSync(path.join(dir, 'a/.git'));
  symlinkSync('.git', path.join(dir, 'a/.git'));
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule .git that loops agreement', () => {
  const unwritable = { code: 'PERMISSION_DENIED', path: expect.stringMatching(/a\/\.git$/) };
  for (const [when, command, exit, refusal] of [
    ['rm', RM_A, FATAL, unwritable],
    ['rm with force', RM_FORCE_A, FATAL, unwritable],
    ['deinit', deinit('a'), FATAL, unwritable],
    ['deinit with force', deinit('a', { force: true }), DONE],
  ] as const) {
    agree(when, [
      {
        given: 'a .git that links to itself',
        seed: dotGitLoops,
        ...command,
        exit,
        ...(refusal === undefined ? {} : { refusal }),
      },
    ]);
  }
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule path a name left agreement', () => {
  const checkedOut = updatedWith({ name: 'n', path: 'p' });
  const RM_P: Command = { args: ['rm', '-q', 'p'], call: (ctx) => rm(ctx, ['p']) };
  const nothingAtP = { code: 'SUBMODULE_NAME_NOT_FOUND', path: 'p' };
  agree('init', [
    {
      given: 'a gitlink there',
      seed: inDir(registeredWith({ name: 'n', path: 'p' }), gitmodules(PATH_LEFT)),
      ...INIT,
      exit: FATAL,
      refusal: nothingAtP,
    },
    {
      given: 'a gitlink where the name went',
      seed: inDir(registeredWith({ name: 'n', path: 'q' }), gitmodules(PATH_LEFT)),
      ...INIT,
      exit: DONE,
    },
  ]);
  agree('update --init', [
    {
      given: 'a gitlink there',
      seed: inDir(registeredWith({ name: 'n', path: 'p' }), gitmodules(PATH_LEFT)),
      ...UPDATE_INIT,
      exit: FATAL,
      refusal: nothingAtP,
    },
  ]);
  for (const [when, command, exit] of [
    ['update', UPDATE, DONE],
    ['sync', SYNC, DONE],
    ['deinit', deinit('p', { force: true }), DONE],
    ['status', STATUS, DONE],
  ] as const) {
    agree(when, [
      {
        given: 'a checkout there, a file of it edited and ignored under the name',
        seed: inDir(
          checkedOut,
          gitmodules(PATH_LEFT),
          configured('submodule.n.ignore', 'all'),
          (dir) => write(dir, 'p/a', 'edited\n'),
        ),
        ...command,
        exit,
      },
    ]);
  }
  agree('rm', [
    {
      given: 'a checkout there',
      seed: inDir(checkedOut, gitmodules(PATH_LEFT), committed),
      ...RM_P,
      exit: DONE,
    },
  ]);
  agree('rebase', [
    {
      given: 'a gitlink there that a commit moves, and .gitmodules gone upstream',
      seed: movedWithRows(PATH_LEFT),
      args: ['rebase', 'main'],
      call: (ctx) => rebaseRun(ctx, { upstream: 'main' }),
      exit: 1,
      files: ['.git/rebase-merge/patch'],
    },
  ]);
  agree('add', [
    {
      given: 'the name that is held for the path without being found there',
      seed: inDir(based, gitmodules(PATH_LEFT)),
      ...add('p', { name: 'n' }),
      exit: DONE,
    },
  ]);
});

const DASHED = '-u./payload';
const NO_URL = {
  code: 'INVALID_OPTION',
  option: 'submodule.a.url',
  reason: 'no url in .gitmodules',
};
const CHECKED_OUT_FILES = ['.git/modules/a/config'];

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule values that open with a dash', () => {
  const withUrl = (url: string): Seed =>
    inDir(registeredWith(A), gitmodules(`[submodule "a"]\n\tpath = a\n\turl = ${url}\n`));
  agree('init', [
    ...[DASHED, '-', '"-x"'].map((url) => ({
      given: `the url ${url}`,
      seed: withUrl(url),
      ...INIT,
      exit: FATAL,
      refusal: NO_URL,
    })),
    {
      given: 'a url that opens with one after a url that does not',
      seed: withUrl(`${PEER_URL}\n\turl = ${DASHED}`),
      ...INIT,
      exit: DONE,
    },
    {
      given: 'a path that opens with one',
      seed: inDir(withUrl(PEER_URL), (dir) => {
        const id = theirs(dir, 'rev-parse', ':a').trim();
        theirs(dir, 'update-index', '--force-remove', 'a');
        theirs(dir, 'update-index', '--add', '--cacheinfo', `160000,${id},-x`);
        write(dir, '.gitmodules', row('a', '-x'));
      }),
      ...INIT,
      exit: FATAL,
      refusal: { code: 'SUBMODULE_NAME_NOT_FOUND', path: '-x' },
    },
  ]);
  agree('sync', [
    {
      given: 'a url that opens with one, and a checkout',
      seed: inDir(updatedWith(A), gitmodules(`[submodule "a"]\n\tpath = a\n\turl = ${DASHED}\n`)),
      ...SYNC,
      exit: DONE,
      files: CHECKED_OUT_FILES,
    },
  ]);
});

/** A pattern file, and whether the path under it is inside; the `.gitmodules` is, unless said. */
const SPARSE_PATTERNS = [
  { cone: true, text: '/*\n!/*/\n/in/\n', at: 'in/s', inside: true },
  { cone: true, text: '/*\n!/*/\n/in/\n', at: 'out/s', inside: false },
  { cone: true, text: '/*\n!/*/\n/in/\n', at: 'top', inside: false },
  { cone: true, text: '/*\n!/*/\n/d/\n!/d/*/\n/d/s/\n', at: 'd/s', inside: true },
  { cone: true, text: '/*\n!/*/\n/d/\n!/d/*/\n/d/s/\n', at: 'd/t', inside: false },
  { cone: false, text: '/.gitmodules\n/s/\n', at: 's', inside: true },
  { cone: false, text: '/.gitmodules\n/s/*\n', at: 's', inside: true },
  { cone: false, text: '/.gitmodules\n/s/?*\n', at: 's', inside: false },
  { cone: false, text: '/.gitmodules\n/s\n', at: 'd/s', inside: false },
  { cone: false, text: '/.gitmodules\nd/s\n', at: 'd/s', inside: true },
  { cone: false, text: '/*\n!/s/\n', at: 's', inside: false },
  { cone: false, text: '/*\n!/d/*\n', at: 'd/s', inside: false },
  { cone: false, text: '/*\n!\r\n', at: 's', inside: false },
];
const outsideSparse = (what: string) => ({
  code: 'UNSUPPORTED_OPERATION',
  operation: 'submodule.add',
  reason: `${what} is outside the sparse checkout`,
});

const sparseBy = (text: string, { cone = false, on = true } = {}): Seed =>
  inDir(
    based,
    configured('core.sparseCheckout', String(on)),
    configured('core.sparseCheckoutCone', String(cone)),
    (dir) => write(dir, '.git/info/sparse-checkout', text),
  );

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule add under a sparse checkout', () => {
  agree(
    'add',
    SPARSE_PATTERNS.map(({ cone, text, at, inside }) => ({
      given: `the path ${at}, cone = ${cone} and the patterns ${JSON.stringify(text)}`,
      seed: sparseBy(text, { cone }),
      ...add(at),
      ...(inside ? { exit: DONE } : { exit: FATAL, refusal: outsideSparse(at) }),
    })),
  );
  agree('add', [
    {
      given: 'patterns that leave the path out and the sparse checkout off',
      seed: sparseBy('/.gitmodules\n', { on: false }),
      ...add('s'),
      exit: DONE,
    },
    {
      given: 'the sparse checkout on and no pattern file',
      seed: inDir(sparseBy(''), (dir) => rmSync(path.join(dir, '.git/info/sparse-checkout'))),
      ...add('s'),
      exit: DONE,
    },
    {
      given: 'patterns that hold the path in another case and core.ignorecase',
      seed: inDir(sparseBy('/.gitmodules\n/S/\n'), configured('core.ignorecase', 'true')),
      ...add('s'),
      exit: DONE,
    },
    {
      given: 'patterns that hold the path and leave .gitmodules out',
      seed: sparseBy('/s/\n'),
      ...add('s'),
      exit: FATAL,
      refusal: outsideSparse('.gitmodules'),
    },
    {
      given: 'a path below a .git that the patterns leave out',
      seed: sparseBy('/.gitmodules\n'),
      ...add('s/.git/x', { name: 'q' }),
      exit: DONE,
    },
    {
      given: 'an alias of .git that the patterns leave out',
      seed: sparseBy('/.gitmodules\n'),
      ...add('git~1/x', { name: 'q' }),
      exit: FATAL,
      refusal: outsideSparse('git~1/x'),
    },
  ]);
});

const indexLocked: Seed = (dir) => write(dir, '.git/index.lock', '');
const LOCKED = expect.objectContaining({ code: 'RESOURCE_LOCKED', resource: 'index' });

describe.skipIf(!GIT_AVAILABLE || !POSIX)('submodule add agreement', () => {
  agree('add', DOT_GIT_PATHS);
  agree('add', [
    {
      given: 'the index locked',
      seed: inDir(based, indexLocked),
      ...add('a'),
      exit: FATAL,
      refusal: LOCKED,
    },
    {
      given: 'the index locked, and a path the index holds',
      seed: inDir(based, indexLocked),
      ...add('k'),
      exit: FATAL,
      refusal: { code: 'SUBMODULE_PATH_EXISTS', path: 'k' },
    },
    {
      given: 'the index locked, and a directory that holds a file at the path',
      seed: inDir(based, indexLocked, (dir) => write(dir, 'd/f', 'mine\n')),
      ...add('d'),
      exit: FATAL,
      refusal: LOCKED,
    },
    {
      given: 'a path below a tracked file that is gone',
      seed: inDir(based, (dir) => rmSync(path.join(dir, 'k'))),
      ...add('k/x'),
      exit: DONE,
    },
    ...[
      { given: 'submodule.active naming the path', active: 'a' },
      { given: 'submodule.active matching every path', active: '*' },
      { given: 'submodule.active naming another path', active: 'b' },
      { given: 'submodule.active naming the path below ./', active: './a' },
      { given: 'submodule.active naming a path above the work tree', active: '../a' },
      { given: 'submodule.active empty', active: '' },
    ].map(({ given, active }) => ({
      given,
      seed: inDir(based, configured('submodule.active', active)),
      ...add('a'),
      exit: DONE,
    })),
    {
      given: 'submodule.active without a value',
      seed: inDir(based, configLines('[submodule]\n\tactive\n')),
      ...add('a'),
      exit: DONE,
    },
    {
      given: 'submodule.active naming the directory above the path',
      seed: inDir(based, configured('submodule.active', 'l')),
      ...add('l/a'),
      exit: DONE,
    },
    {
      given: 'submodule.active with a star that crosses a directory',
      seed: inDir(based, configured('submodule.active', 'l*')),
      ...add('l/a'),
      exit: DONE,
    },
    {
      given: 'submodule.active naming the path and the name deactivated',
      seed: inDir(
        based,
        configured('submodule.active', 'a'),
        configured('submodule.a.active', 'false'),
      ),
      ...add('a'),
      exit: DONE,
    },
    {
      given: 'a path that makes .gitmodules a directory',
      seed: based,
      ...add('.gitmodules/x', { name: 'q' }),
      exit: FATAL,
      refusal: expect.objectContaining({ code: 'PERMISSION_DENIED' }),
    },
    {
      given: 'an executable .gitmodules',
      seed: besideB(executableGitmodules),
      ...add('a'),
      exit: DONE,
    },
    {
      given: '.gitmodules with CRLF line ends under core.autocrlf = input',
      seed: besideB(carriageReturnGitmodules),
      ...add('a'),
      exit: DONE,
    },
    {
      given: '.gitmodules covered by an ignore rule',
      seed: inDir(based, (dir) => write(dir, '.gitignore', '.gitmodules\n')),
      ...add('a'),
      exit: DONE,
    },
    {
      given: 'the name on the path, then on another',
      seed: inDir(based, gitmodules(`${row('m', 'z')}${row('m', 'other')}`)),
      ...add('z', { name: 'm' }),
      exit: FATAL,
      refusal: {
        code: 'INVALID_OPTION',
        option: 'submodule.add.name',
        reason: "'m' already used for path 'other'",
      },
    },
    {
      given: 'an update mode git refuses in the row of another submodule',
      seed: besideB(gitmodules(`${row('b', 'b')}\tupdate = !x\n`)),
      ...add('a'),
      exit: FATAL,
      refusal: badMode('b', '!x'),
    },
  ]);
});
