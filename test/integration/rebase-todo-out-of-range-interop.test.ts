/**
 * Cross-tool interop — interactive todo lines naming commits outside onto..HEAD. git does not
 * refuse such a line: it replays the named commit wherever the line stands, folds a leading
 * pick whose parent is the new base into the start, peels a tag, and stops on an empty pick.
 * Every row replays the same history in a git repository and a tsgit repository and compares
 * the resulting history, reflogs, hook log (stdin of `post-rewrite` and the `post-checkout`
 * arguments included) and the bytes of the rebase state, under one pinned clock.
 *
 * @proves
 *   surface:        rebase, rebase.continue, rebase.skip, rebase.abort
 *   bucket:         cross-tool-interop
 *   unique:         a todo line naming any commit replays as git replays it, and git's todo parser refusals leave git's state
 *   interopSurface: rebaseMerge
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RebaseTodoFault } from '../../src/domain/commands/error.js';
import { TsgitError, type TsgitErrorData } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import {
  gitRebaseStep,
  gitRebaseTodo,
  installHookLog,
  readDirBytes,
  readHookLog,
} from './rebase-hook-log.js';

const ROW_TIMEOUT = 60_000;
const EPOCH = 1_700_000_000;
const HOOKS = [
  'pre-rebase',
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'post-checkout',
  'post-rewrite',
];
const STATE_MARKERS = ['REBASE_HEAD', 'CHERRY_PICK_HEAD', 'ORIG_HEAD'];
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
};

let root: string;
let prefixEditor: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, message: string): void => {
  writeFileSync(path.join(dir, file), `${file}\n`);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', message);
};

/** main: base, m1. topic (from base): t1, t2. side (from base): s1, then a --no-ff merge of side2 (q1). other (from main): o1. */
const setUpRange = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', 'base');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 't1', 't1');
  commitFile(dir, 't2', 't2');
  dated(dir, 'checkout', '-q', '-b', 'side', 'main');
  commitFile(dir, 's', 's1');
  dated(dir, 'checkout', '-q', '-b', 'side2');
  commitFile(dir, 'q', 'q1');
  dated(dir, 'checkout', '-q', 'side');
  dated(dir, 'merge', '-q', '--no-ff', '-m', 'merge side2', 'side2');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'm', 'm1');
  dated(dir, 'checkout', '-q', '-b', 'other');
  commitFile(dir, 'o', 'o1');
  dated(dir, 'tag', '-a', 'tag-side', '-m', 'tag-side', 'side^1');
  dated(dir, 'checkout', '-q', 'topic');
  installHookLog(dir, HOOKS);
};

type Verb = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';
interface Step {
  readonly verb: Verb;
  readonly rev: string;
  readonly message?: string;
}

const step = (verb: Verb, rev: string, message?: string): Step =>
  message === undefined ? { verb, rev } : { verb, rev, message };

const oidOf = (dir: string, rev: string): string => dated(dir, 'rev-parse', rev).trim();

const subjectOf = (dir: string, rev: string): string =>
  dated(dir, 'log', '-1', '--format=%s', rev).trim();

const openAtEpoch = async (dir: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return openRepository({ cwd: dir });
};

const freshDir = (): string => path.join(root, `git-${Math.random().toString(36).slice(2)}`);

const runBoth = async (upstream: string, steps: ReadonlyArray<Step>) => {
  const theirs = freshDir();
  const ours = `${theirs}-ts`;
  setUpRange(theirs);
  setUpRange(ours);
  const rewords = steps.some(({ verb }) => verb === 'reword');
  gitRebaseTodo(
    theirs,
    upstream,
    steps.map(({ verb, rev }) => `${verb} ${oidOf(theirs, rev)} # ${subjectOf(theirs, rev)}`),
    rewords ? prefixEditor : 'true',
  );
  const repo = await openAtEpoch(ours);
  await repo.rebase.run({
    upstream,
    interactive: steps.map(({ verb, rev, message }) => ({
      action: verb,
      oid: oidOf(ours, rev),
      ...(message === undefined ? {} : { message }),
    })),
  });
  return { theirs, ours };
};

const gitOut = (dir: string, ...args: ReadonlyArray<string>): string => dated(dir, ...args);

const markers = (dir: string): Record<string, string> =>
  Object.fromEntries(
    STATE_MARKERS.filter((name) => existsSync(path.join(dir, '.git', name))).map((name) => [
      name,
      readFileSync(path.join(dir, '.git', name), 'utf8'),
    ]),
  );

const HOOK_CALL = new RegExp(`^(${HOOKS.join('|')})( |$)|^[0-9a-f]{40} [0-9a-f]{40}$`);

/** git's editor template is part of the message hooks' file; tsgit takes the message as data, so only the calls and the rewrite pairs compare. */
const callsOnly = (log: string): string =>
  log
    .split('\n')
    .filter((line) => HOOK_CALL.test(line))
    .join('\n');

const snapshot = (dir: string, editor: boolean) => ({
  log: gitOut(dir, 'log', '--format=%H %P %s', 'HEAD'),
  headReflog: gitOut(dir, 'reflog', '--format=%H %gs', 'HEAD'),
  topicReflog: gitOut(dir, 'reflog', '--format=%H %gs', 'topic'),
  head: gitOut(dir, 'rev-parse', 'HEAD'),
  topic: gitOut(dir, 'rev-parse', 'topic'),
  hooks: editor ? callsOnly(readHookLog(dir)) : readHookLog(dir),
  state: readDirBytes(dir, 'rebase-merge'),
  markers: markers(dir),
});

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-out-of-range-')));
  prefixEditor = path.join(root, 'prefix-editor.sh');
  writeFileSync(prefixEditor, ['#!/bin/sh', `sed -i.bak '1s/^/RW-/' "$1"`, ''].join('\n'));
  chmodSync(prefixEditor, 0o755);
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

interface Row {
  readonly id: string;
  readonly upstream: string;
  readonly steps: ReadonlyArray<Step>;
  /** the todo runs git's editor (reword, squash) */
  readonly editor?: true;
}

const WHOLE = [step('pick', 'topic~1'), step('pick', 'topic')] as const;
const around = (middle: Step): ReadonlyArray<Step> => [WHOLE[0], middle, WHOLE[1]];

const ROWS: ReadonlyArray<Row> = [
  { id: 'I1 an out-of-range pick', upstream: 'main', steps: around(step('pick', 'side^1')) },
  {
    id: 'I2 an edit stop on an out-of-range commit',
    upstream: 'main',
    steps: around(step('edit', 'side^1')),
  },
  {
    id: 'I3 a reword of an out-of-range commit',
    upstream: 'main',
    steps: around(step('reword', 'side^1', 'RW-s1')),
    editor: true,
  },
  {
    id: 'I4 a squash of an out-of-range commit',
    upstream: 'main',
    steps: around(step('squash', 'side^1')),
    editor: true,
  },
  {
    id: 'I5 a fixup of an out-of-range commit',
    upstream: 'main',
    steps: around(step('fixup', 'side^1')),
  },
  {
    id: 'I7 a leading out-of-range pick',
    upstream: 'main',
    steps: [step('pick', 'side^1'), ...WHOLE],
  },
  {
    id: 'I8 a leading pick folded into the start',
    upstream: 'main',
    steps: [step('pick', 'other'), ...WHOLE],
  },
  {
    id: 'I9 a tag of an out-of-range commit',
    upstream: 'main',
    steps: around(step('pick', 'tag-side')),
  },
  {
    id: 'I10 an empty pick of an ancestor of onto',
    upstream: 'main',
    steps: around(step('pick', 'main~1')),
  },
  { id: 'I10 an empty pick of onto itself', upstream: 'main', steps: around(step('pick', 'main')) },
  {
    id: 'a leading pick fold with differing oids',
    upstream: 'main~1',
    steps: [step('pick', 'topic~1'), step('pick', 'side^1'), step('pick', 'topic')],
  },
];

describe.skipIf(!GIT_AVAILABLE)('rebase todo naming out-of-range commits interop', () => {
  describe.each(ROWS)('Given $id', ({ upstream, steps, editor }) => {
    describe('When both tools replay the todo', () => {
      it(
        'Then history, reflogs, hooks and rebase state match git',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const { theirs, ours } = await sut(upstream, steps);

          // Assert
          expect(snapshot(ours, editor === true)).toEqual(snapshot(theirs, editor === true));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a leading pick fold under main~1 with differing oids', () => {
    describe('When both tools replay the todo', () => {
      it(
        'Then post-checkout names the original and the folded head and the start reflog names main~1',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const { ours } = await sut('main~1', [
            step('pick', 'topic~1'),
            step('pick', 'side^1'),
            step('pick', 'topic'),
          ]);

          // Assert
          const [t1, t2] = [oidOf(ours, 'ORIG_HEAD~1'), oidOf(ours, 'ORIG_HEAD')];
          expect(readHookLog(ours)).toContain(`post-checkout ${t2} ${t1} 1\n`);
          expect(gitOut(ours, 'reflog', '--format=%gs', 'HEAD')).toContain(
            'rebase (start): checkout main~1',
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});

/** One todo line of a refusal row: `rev` is resolved in the repository, or taken as typed when `literal`. */
interface Line {
  readonly verb: Verb;
  readonly rev: string;
  readonly literal?: true;
  readonly message?: string;
}

const line = (verb: Verb, rev: string): Line =>
  verb === 'reword' ? { verb, rev, message: 'RW' } : { verb, rev };
const typed = (verb: Verb, rev: string): Line => ({ verb, rev, literal: true });

const ABSENT_OID = '1'.repeat(40);
const TREE = 'topic^{tree}';
const BLOB = 'topic:t1';
const MERGE = 'side';
const ADVICE = "error: please fix this using 'git rebase --edit-todo'.";
const T1 = line('pick', 'topic~1');
const T2 = line('pick', 'topic');

const setUpRefusal = (dir: string): void => {
  setUpRange(dir);
  dated(dir, 'tag', '-a', 'tag-tree', '-m', 'tag-tree', TREE);
};

const resolved = (dir: string, { rev, literal }: Line): string =>
  literal === true ? rev : oidOf(dir, rev);

/** tsgit stores the instruction's revision as given, so git's todo carries no subject comment. */
const todoLine = (dir: string, entry: Line): string => `${entry.verb} ${resolved(dir, entry)}`;

/** git's `error:` lines for a parser refusal, rebuilt from the faults (the library emits no text). */
const gitErrorLines = (fault: RebaseTodoFault, theirs: string): ReadonlyArray<string> => {
  const invalid = `error: invalid line ${fault.line}: ${fault.action} ${fault.revision}`;
  switch (fault.reason) {
    case 'unresolvable':
      return [`error: could not parse '${fault.revision}'`, invalid];
    case 'missing-object':
      return [invalid];
    case 'not-a-commit':
      return [
        `error: object ${oidOf(theirs, fault.revision)} is a ${fault.type}, not a commit`,
        invalid,
      ];
    case 'merge-commit':
      return [
        fault.action === 'squash' || fault.action === 'fixup'
          ? 'error: cannot squash merge commit into another commit'
          : `error: '${fault.action}' does not accept merge commits`,
        invalid,
      ];
    case 'no-previous-commit':
      return [`error: cannot '${fault.action}' without a previous commit`];
  }
};

/** git's `error:` lines up to, and excluding, the `--edit-todo` advice. */
const gitStderrErrors = (stderr: string): ReadonlyArray<string> => {
  const errors = stderr.split('\n').filter((entry) => entry.startsWith('error:'));
  const advice = errors.indexOf(ADVICE);
  return advice === -1 ? errors : errors.slice(0, advice);
};

const rebuiltLines = (faults: ReadonlyArray<RebaseTodoFault>, theirs: string) =>
  faults.flatMap((fault) => gitErrorLines(fault, theirs));

const refusalOf = async (action: () => Promise<unknown>): Promise<TsgitErrorData | undefined> => {
  try {
    await action();
    return undefined;
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
};

const faultsOf = (data: TsgitErrorData | undefined): ReadonlyArray<RebaseTodoFault> => {
  if (data?.code !== 'REBASE_TODO_INVALID')
    throw new Error(`expected a todo refusal: ${data?.code}`);
  return data.faults;
};

/** The old and new id columns of a reflog file, which `reflog --format` does not print. */
const reflogIds = (dir: string, ref: string): string => {
  const file = path.join(dir, '.git', 'logs', ref);
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.split(' ').slice(0, 2).join(' '))
    .join('\n');
};

const refusalState = (dir: string) => {
  const origHead = path.join(dir, '.git', 'ORIG_HEAD');
  return {
    state: readDirBytes(dir, 'rebase-merge'),
    origHead: existsSync(origHead) ? readFileSync(origHead, 'utf8') : null,
    head: readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8'),
    headReflog: gitOut(dir, 'reflog', '--format=%H %gs', 'HEAD'),
    topicReflog: gitOut(dir, 'reflog', '--format=%H %gs', 'topic'),
    headIds: reflogIds(dir, 'HEAD'),
    topicIds: reflogIds(dir, 'refs/heads/topic'),
    topic: gitOut(dir, 'rev-parse', 'topic'),
    hooks: readHookLog(dir),
  };
};

interface RefusalOptions {
  readonly setup?: (dir: string) => void;
  readonly gitSetup?: (dir: string) => void;
  readonly autostash?: true;
}

/** Both tools run the same todo from a fresh fixture; tsgit's outcome is whatever it threw. */
const refuseBoth = async (lines: ReadonlyArray<Line>, options: RefusalOptions = {}) => {
  const theirs = freshDir();
  const ours = `${theirs}-ts`;
  for (const dir of [theirs, ours]) {
    setUpRefusal(dir);
    options.setup?.(dir);
  }
  options.gitSetup?.(theirs);
  const gitResult = gitRebaseTodo(
    theirs,
    'main',
    lines.map((entry) => todoLine(theirs, entry)),
  );
  const repo = await openAtEpoch(ours);
  const data = await refusalOf(() =>
    repo.rebase.run({
      upstream: 'main',
      ...(options.autostash === undefined ? {} : { autostash: true }),
      interactive: lines.map((entry) => ({
        action: entry.verb,
        oid: resolved(ours, entry),
        ...(entry.message === undefined ? {} : { message: entry.message }),
      })),
    }),
  );
  return { theirs, ours, gitResult, data };
};

type Resume = 'continue' | 'skip' | 'abort';

const gitResume = (dir: string, resume: Resume) =>
  resume === 'abort'
    ? tryRunGitWithExit(['-C', dir, 'rebase', '--abort'], { env: DATED_ENV })
    : gitRebaseStep(dir, `--${resume}`);

const tsgitResume = async (dir: string, resume: Resume) => {
  const repo = await openAtEpoch(dir);
  return refusalOf(() => repo.rebase[resume]());
};

/** Drops the second line of the todo, as a user fixing the refused line would. */
const repairTodo = (dir: string): void => {
  const todo = path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo');
  const lines = readFileSync(todo, 'utf8').split('\n');
  lines.splice(1, 1);
  writeFileSync(todo, lines.join('\n'));
};

interface RefusalRow {
  readonly id: string;
  readonly lines: ReadonlyArray<Line>;
}

const around1 = (middle: Line): ReadonlyArray<Line> => [T1, middle, T2];

const REASON_ROWS: ReadonlyArray<RefusalRow> = [
  { id: 'an unknown name', lines: around1(typed('pick', 'nosuch')) },
  { id: 'an unknown abbreviation', lines: around1(typed('pick', '0000000')) },
  { id: 'an absent object id', lines: around1(typed('pick', ABSENT_OID)) },
  { id: 'a tree', lines: around1(line('pick', TREE)) },
  { id: 'a blob', lines: around1(line('pick', BLOB)) },
  { id: 'a tag of a tree', lines: around1(line('pick', 'tag-tree')) },
  { id: 'a pick of a merge', lines: around1(line('pick', MERGE)) },
  { id: 'an edit of a merge', lines: around1(line('edit', MERGE)) },
  { id: 'a reword of a merge', lines: around1(line('reword', MERGE)) },
  { id: 'a squash of a merge', lines: around1(line('squash', MERGE)) },
  { id: 'a fixup of a merge', lines: around1(line('fixup', MERGE)) },
  { id: 'a drop of a tree', lines: around1(line('drop', TREE)) },
  { id: 'a drop of an absent object id', lines: around1(typed('drop', ABSENT_OID)) },
  {
    id: 'every fault of the todo',
    lines: [line('pick', TREE), typed('pick', 'nosuch'), T2],
  },
  {
    id: 'a squash before any pick then a tree',
    lines: [line('squash', 'topic~1'), line('pick', TREE)],
  },
  { id: 'a tree then a squash', lines: [line('pick', TREE), line('squash', 'topic~1')] },
  { id: 'a squash of a merge then a pick', lines: [line('squash', MERGE), T1] },
  { id: 'a leading squash', lines: [line('squash', 'topic~1'), T2] },
  { id: 'a leading squash of an out-of-range commit', lines: [line('squash', 'side^1'), T2] },
  { id: 'a squash after drops', lines: [line('drop', 'topic~1'), line('squash', 'topic')] },
  { id: 'a fixup after drops', lines: [line('drop', 'topic~1'), line('fixup', 'topic')] },
  {
    id: 'a tree after an out-of-range first pick',
    lines: [line('pick', 'other'), line('pick', TREE), T1],
  },
];

const START_PROBE_OUT = 'start-probe.out';

/** A `post-checkout` hook that writes what a rebase in progress looks like to it. */
const installStartProbe = (dir: string): void => {
  writeFileSync(
    path.join(dir, '.git', 'hooks', 'post-checkout'),
    [
      '#!/bin/sh',
      'G="$(git rev-parse --git-dir)"',
      `{ ls "$G/rebase-merge" 2>&1; [ -e "$G/ORIG_HEAD" ] && echo ORIG_HEAD; git symbolic-ref -q HEAD || echo detached; } > "$G/${START_PROBE_OUT}"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
};

describe.skipIf(!GIT_AVAILABLE)('rebase todo refusals interop', () => {
  describe.each(REASON_ROWS)('Given a todo with $id', ({ lines }) => {
    describe('When both tools run it', () => {
      it(
        'Then both refuse alike and leave the same start state, faults and hook log',
        async () => {
          // Arrange
          const sut = refuseBoth;

          // Act
          const { theirs, ours, gitResult, data } = await sut(lines);

          // Assert
          expect(gitResult.exitCode).toBe(1);
          expect(data?.code).toBe('REBASE_TODO_INVALID');
          expect(rebuiltLines(faultsOf(data), theirs)).toEqual(gitStderrErrors(gitResult.stderr));
          expect(refusalState(ours)).toEqual(refusalState(theirs));
          expect(refusalState(ours).hooks).toMatch(/^pre-rebase[^\n]*\npost-checkout [^\n]*\n$/);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a fold-eligible first line followed by a tree', () => {
    describe('When both tools run it', () => {
      it(
        'Then HEAD sits at onto in both',
        async () => {
          // Arrange
          const sut = refuseBoth;

          // Act
          const { theirs, ours } = await sut([line('pick', 'other'), line('pick', TREE), T1]);

          // Assert
          expect(readFileSync(path.join(ours, '.git', 'HEAD'), 'utf8')).toBe(
            `${oidOf(ours, 'main')}\n`,
          );
          expect(readFileSync(path.join(theirs, '.git', 'HEAD'), 'utf8')).toBe(
            `${oidOf(theirs, 'main')}\n`,
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a todo of drops only', () => {
    describe('When both tools run it', () => {
      it(
        'Then both finish with the branch at onto, equal reflogs and no post-rewrite',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const { theirs, ours } = await sut('main', [
            step('drop', 'topic~1'),
            step('drop', 'topic'),
          ]);

          // Assert
          expect(snapshot(ours, false)).toEqual(snapshot(theirs, false));
          expect(oidOf(ours, 'topic')).toBe(oidOf(ours, 'main'));
          expect(readHookLog(ours)).not.toContain('post-rewrite');
          expect(existsSync(path.join(ours, '.git', 'rebase-merge'))).toBe(false);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a dirty tree and an autostash under a refusing todo', () => {
    describe('When both tools run it then abort', () => {
      it(
        'Then the autostash is kept in the state and the abort re-applies it',
        async () => {
          // Arrange
          const dirty = (dir: string): void => writeFileSync(path.join(dir, 'a'), 'dirty\n');
          const { theirs, ours, data } = await refuseBoth(around1(line('pick', TREE)), {
            setup: dirty,
            gitSetup: (dir) => dated(dir, 'config', 'rebase.autostash', 'true'),
            autostash: true,
          });
          const keptTheirs = readDirBytes(theirs, 'rebase-merge').autostash;
          const sut = tsgitResume;

          // Act
          const aborted = await sut(ours, 'abort');
          gitResume(theirs, 'abort');

          // Assert
          expect(data?.code).toBe('REBASE_TODO_INVALID');
          expect(keptTheirs).toMatch(/^[0-9a-f]{40}\n$/);
          expect(aborted).toBeUndefined();
          expect(gitOut(ours, 'status', '--porcelain')).toBe(' M a\n');
          expect(gitOut(theirs, 'status', '--porcelain')).toBe(' M a\n');
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a valueless commit.cleanup under a refusing todo', () => {
    describe('When both tools run it', () => {
      it(
        'Then both refuse before any write',
        async () => {
          // Arrange
          const valueless = (dir: string): void =>
            appendFileSync(path.join(dir, '.git', 'config'), '[commit]\n\tcleanup\n');
          const sut = refuseBoth;

          // Act
          const { theirs, ours, gitResult, data } = await sut(around1(line('pick', TREE)), {
            setup: valueless,
          });

          // Assert
          expect(gitResult.exitCode).toBe(128);
          expect(data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
          for (const dir of [theirs, ours]) {
            expect(refusalState(dir).origHead).toBe(`${oidOf(dir, 'side^1')}\n`);
            expect(refusalState(dir).hooks).toBe('pre-rebase main\n');
            expect(refusalState(dir).state).toEqual({});
            expect(gitOut(dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/topic\n');
          }
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ['continue', 'a clean tree', (_dir: string): void => undefined],
    [
      'skip',
      'a dirty tracked file',
      (dir: string): void => writeFileSync(path.join(dir, 'a'), 'dirty\n'),
    ],
  ] as const)(
    'Given each tool on its refused state with a valueless commit.cleanup',
    (resume, label, dirty) => {
      describe(`When it receives a ${resume} over ${label}`, () => {
        it(
          'Then both refuse on the cleanup before the todo and leave the same state',
          async () => {
            // Arrange
            const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
            for (const dir of [theirs, ours]) {
              appendFileSync(path.join(dir, '.git', 'config'), '[commit]\n\tcleanup\n');
              dirty(dir);
            }
            const before = refusalState(ours).state;

            // Act
            const git = gitResume(theirs, resume);
            const data = await tsgitResume(ours, resume);

            // Assert
            expect(git.exitCode).toBe(128);
            expect(git.stderr).toContain("missing value for 'commit.cleanup'");
            expect(data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
            expect(refusalState(ours).state).toEqual(before);
            expect(readFileSync(path.join(ours, 'a'), 'utf8')).toBe(
              readFileSync(path.join(theirs, 'a'), 'utf8'),
            );
            expect(refusalState(ours)).toEqual(refusalState(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    ['continue', 'a continue'],
    ['skip', 'a skip'],
  ] as const)('Given each tool on its own refused state', (resume, label) => {
    describe(`When it receives ${label}`, () => {
      it(
        'Then it refuses again with the state bytes unchanged',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          const before = refusalState(ours).state;

          // Act
          const git = gitResume(theirs, resume);
          const data = await tsgitResume(ours, resume);

          // Assert
          expect(git.exitCode).toBe(1);
          expect(rebuiltLines(faultsOf(data), theirs)).toEqual(gitStderrErrors(git.stderr));
          expect(refusalState(ours).state).toEqual(before);
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given each tool on its own refused state', () => {
    describe('When it aborts', () => {
      it(
        'Then HEAD returns to the branch, the reflog names the abort and the state is gone',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          const sut = tsgitResume;

          // Act
          const data = await sut(ours, 'abort');
          const git = gitResume(theirs, 'abort');

          // Assert
          expect(data).toBeUndefined();
          expect(git.exitCode).toBe(0);
          expect(refusalState(ours)).toEqual(refusalState(theirs));
          expect(gitOut(ours, 'reflog', '-1', '--format=%gs', 'HEAD')).toBe(
            'rebase (abort): returning to refs/heads/topic\n',
          );
          expect(existsSync(path.join(ours, '.git', 'rebase-merge'))).toBe(false);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ['an edit then a pick', 'edit T1\npick T2'],
    ['a pick then an edit', 'pick T1\nedit T2'],
  ])('Given a repaired refused todo of %s with no final newline', (_label, template) => {
    describe('When both tools continue to the edit stop', () => {
      it(
        'Then done and the live todo hold the same bytes',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) {
            const text = template
              .replace('T1', oidOf(dir, 'topic~1'))
              .replace('T2', oidOf(dir, 'topic'));
            writeFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo'), text);
          }

          // Act
          const git = gitResume(theirs, 'continue');
          const data = await tsgitResume(ours, 'continue');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(data).toBeUndefined();
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a repaired refused todo whose unterminated last pick meets an untracked file', () => {
    describe('When both tools continue past the edit stop', () => {
      it(
        'Then both refuse the pick, leave it rescheduled and hold the same state bytes',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) {
            const text = `edit ${oidOf(dir, 'topic~1')}\npick ${oidOf(dir, 'topic')}`;
            writeFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo'), text);
          }
          gitResume(theirs, 'continue');
          await tsgitResume(ours, 'continue');
          for (const dir of [theirs, ours]) writeFileSync(path.join(dir, 't2'), 'occ\n');

          // Act
          const git = gitResume(theirs, 'continue');
          const data = await tsgitResume(ours, 'continue');

          // Assert
          expect(git.exitCode).toBe(1);
          expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['t2'] });
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    [
      'comments and a blank line before the pick',
      (t1: string, t2: string) => `pick ${t1}\n# c\n\npick ${t2} # sub\n# tail\n`,
      false,
    ],
    [
      'an unterminated pick after an edit and a trailing comment',
      (t1: string, t2: string) => `edit ${t1}\npick ${t2}\n# tail`,
      true,
    ],
  ])('Given a repaired refused todo with %s', (_name, todoOf, editFirst) => {
    describe('When both tools meet an untracked file at the pick', () => {
      it(
        'Then both reschedule it and hold the same todo and done bytes',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) {
            const text = todoOf(oidOf(dir, 'topic~1'), oidOf(dir, 'topic'));
            writeFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo'), text);
          }
          if (editFirst) {
            gitResume(theirs, 'continue');
            await tsgitResume(ours, 'continue');
          }
          for (const dir of [theirs, ours]) writeFileSync(path.join(dir, 't2'), 'occ\n');

          // Act
          const git = gitResume(theirs, 'continue');
          const data = await tsgitResume(ours, 'continue');

          // Assert
          expect(git.exitCode).toBe(1);
          expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['t2'] });
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given staged changes on a repaired refused state', () => {
    describe('When both tools continue', () => {
      it(
        'Then both refuse and leave the same rebase-merge bytes',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) {
            repairTodo(dir);
            writeFileSync(path.join(dir, 'staged'), 'x\n');
            dated(dir, 'add', 'staged');
          }

          // Act
          const git = gitResume(theirs, 'continue');
          const data = await tsgitResume(ours, 'continue');

          // Assert
          expect(git.exitCode).not.toBe(0);
          expect(data).toEqual({
            code: 'WORKING_TREE_DIRTY',
            localChanges: ['staged'],
            untracked: [],
          });
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ['a refusing tree', around1(line('pick', TREE))],
    ['a fold-eligible first line and a tree', [line('pick', 'other'), line('pick', TREE), T1]],
  ])('Given git refuses %s', (_label, lines) => {
    describe('When tsgit aborts its state', () => {
      it(
        'Then the result equals git aborting its own twin',
        async () => {
          // Arrange
          const first = await refuseBoth(lines);
          const twin = await refuseBoth(lines);

          // Act
          const data = await tsgitResume(first.theirs, 'abort');
          gitResume(twin.theirs, 'abort');

          // Assert
          expect(data).toBeUndefined();
          expect(refusalState(first.theirs)).toEqual(refusalState(twin.theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe("When the line is deleted and tsgit continues git's state", () => {
      it(
        'Then it finishes as git continuing the twin',
        async () => {
          // Arrange
          const first = await refuseBoth(lines);
          const twin = await refuseBoth(lines);
          repairTodo(first.theirs);
          repairTodo(twin.theirs);

          // Act
          const data = await tsgitResume(first.theirs, 'continue');
          const git = gitResume(twin.theirs, 'continue');

          // Assert
          expect(data).toBeUndefined();
          expect(git.exitCode).toBe(0);
          expect(snapshot(first.theirs, false)).toEqual(snapshot(twin.theirs, false));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When git continues the state tsgit refused after the same repair', () => {
      it(
        'Then it finishes as in the git-only twin',
        async () => {
          // Arrange
          const mine = await refuseBoth(lines);
          const twin = await refuseBoth(lines);
          repairTodo(mine.ours);
          repairTodo(twin.theirs);

          // Act
          const git = gitResume(mine.ours, 'continue');
          const twinGit = gitResume(twin.theirs, 'continue');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(twinGit.exitCode).toBe(0);
          expect(snapshot(mine.ours, false)).toEqual(snapshot(twin.theirs, false));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When git aborts the state tsgit refused', () => {
      it(
        'Then the result equals git aborting its own twin',
        async () => {
          // Arrange
          const mine = await refuseBoth(lines);
          const twin = await refuseBoth(lines);

          // Act
          const git = gitResume(mine.ours, 'abort');
          gitResume(twin.theirs, 'abort');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(refusalState(mine.ours)).toEqual(refusalState(twin.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given git stopped at an edit from a subjectless todo', () => {
    describe('When tsgit continues', () => {
      it(
        'Then it finishes as git continuing the twin',
        async () => {
          // Arrange
          const stopped = (): string => {
            const dir = freshDir();
            setUpRange(dir);
            const bare = (rev: string): string => oidOf(dir, rev);
            gitRebaseTodo(dir, 'main', [`edit ${bare('topic~1')}`, `pick ${bare('topic')}`]);
            return dir;
          };
          const mine = stopped();
          const twin = stopped();

          // Act
          const data = await tsgitResume(mine, 'continue');
          const git = gitResume(twin, 'continue');

          // Assert
          expect(data).toBeUndefined();
          expect(git.exitCode).toBe(0);
          expect(snapshot(mine, false)).toEqual(snapshot(twin, false));
        },
        ROW_TIMEOUT,
      );
    });
  });

  /** Writes a todo as a user repairing the refused one would, `T1`/`T2` standing for the topic commits. */
  const writeRepair = (dir: string, template: string): void => {
    const todo = template
      .replaceAll('T1', oidOf(dir, 'topic~1'))
      .replaceAll('T2', oidOf(dir, 'topic'));
    writeFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo'), todo);
  };

  describe.each([
    ['one-letter verbs', 'p T1\np T2\n'],
    ['text after the object name', 'pick T1 t1\npick T2 t2 more\n'],
    ['an alias and text after the object name', 'p T1 t1\nf T2 not a subject\n'],
    ['indented, tab-separated lines', '  pick\tT1\n\tp T2\n'],
    ['a drop alias', 'p T1\nd T2\n'],
  ])('Given a refused todo repaired with %s', (_label, template) => {
    describe('When both tools continue', () => {
      it(
        'Then they finish alike with the same state',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) writeRepair(dir, template);

          // Act
          const git = gitResume(theirs, 'continue');
          const data = await tsgitResume(ours, 'continue');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(data).toBeUndefined();
          expect(snapshot(ours, false)).toEqual(snapshot(theirs, false));
        },
        ROW_TIMEOUT,
      );
    });
  });
  describe.each([
    ['one-letter verbs', 'p T1\ne T2\n'],
    ['text after the object name', 'pick T1 t1\nedit T2 not a subject\n'],
    ['revision expressions', 'pick topic~1\nedit topic\npick T2\n'],
    ['an abbreviated oid', 'pick T1\nedit T2\n'],
    ['indented, tab-separated lines', '  pick\tT1\n\te T2\n'],
    ['comments and blank lines', '# keep\npick T1\n\n  # note\n e\tT2 no hash\n# tail\npick T1\n'],
  ])('Given a refused todo repaired with %s and an edit', (_label, template) => {
    describe.each(['continue', 'skip'] as const)('When both tools %s', (resume) => {
      it(
        'Then they stop alike and keep each line as written in done and the todo',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) {
            writeRepair(
              dir,
              template.replace(
                'pick T1\nedit T2',
                `pick ${oidOf(dir, 'topic~1').slice(0, 9)}\nedit T2`,
              ),
            );
          }

          // Act
          const git = gitResume(theirs, resume);
          const data = await tsgitResume(ours, resume);

          // Assert
          expect(git.exitCode).toBe(0);
          expect(data).toBeUndefined();
          expect(snapshot(ours, false)).toEqual(snapshot(theirs, false));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['continue', 'skip'] as const)(
    'Given a refused todo repaired with comments before a faulty line',
    (resume) => {
      describe(`When both tools ${resume}`, () => {
        it(
          'Then both number the fault by its line in the file and leave the same state',
          async () => {
            // Arrange
            const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
            for (const dir of [theirs, ours]) {
              writeRepair(dir, '# keep\npick T1\n\n  # note\npick nosuch2\n');
            }

            // Act
            const git = gitResume(theirs, resume);
            const data = await tsgitResume(ours, resume);

            // Assert
            expect(git.exitCode).toBe(1);
            expect(rebuiltLines(faultsOf(data), theirs)).toEqual(gitStderrErrors(git.stderr));
            expect(faultsOf(data).map(({ line: number }) => number)).toEqual([5]);
            expect(refusalState(ours)).toEqual(refusalState(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    ['continue', '-C'],
    ['skip', '-c'],
  ] as const)('Given a refused todo repaired with a fixup %s line', (resume, flag) => {
    describe(`When both tools ${resume}`, () => {
      it(
        'Then git replays it and tsgit refuses before any write',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) writeRepair(dir, `pick T1\nfixup ${flag} T2\n`);
          const before = refusalState(ours);

          // Act
          const git = gitResume(theirs, resume);
          const data = await tsgitResume(ours, resume);

          // Assert
          expect(git.exitCode).toBe(0);
          expect(data).toEqual({
            code: 'INVALID_OPTION',
            option: 'interactive',
            reason: 'interactive instructions cannot carry fixup -C or fixup -c',
          });
          expect(refusalState(ours)).toEqual(before);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['continue', 'skip'] as const)(
    'Given a refused todo emptied of every byte',
    (resume) => {
      describe(`When both tools ${resume}`, () => {
        it(
          'Then both refuse with no commits parsed and leave the same state',
          async () => {
            // Arrange
            const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
            for (const dir of [theirs, ours]) {
              writeFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo'), '');
            }

            // Act
            const git = gitResume(theirs, resume);
            const data = await tsgitResume(ours, resume);

            // Assert
            expect(git.exitCode).toBe(1);
            expect(data).toEqual({ code: 'REBASE_TODO_INVALID', faults: [] });
            expect(refusalState(ours)).toEqual(refusalState(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a flat rebase onto main', () => {
    describe('When both tools run it', () => {
      it(
        'Then post-checkout names the start alike',
        async () => {
          // Arrange
          const theirs = freshDir();
          const ours = `${theirs}-ts`;
          setUpRange(theirs);
          setUpRange(ours);
          const repo = await openAtEpoch(ours);

          // Act
          dated(theirs, 'rebase', 'main');
          await repo.rebase.run({ upstream: 'main' });

          // Assert
          expect(readHookLog(ours)).toBe(readHookLog(theirs));
          expect(readHookLog(ours)).toContain('post-checkout ');
          expect(gitOut(ours, 'reflog', '--format=%gs', 'HEAD')).toContain(
            'rebase (start): checkout main',
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    ['a valid interactive todo', 'interactive'],
    ['a faulty interactive todo', 'faulty'],
    ['a plain rebase', 'plain'],
  ] as const)('Given %s', (_name, form) => {
    describe('When a post-checkout hook looks at the repository as the start fires it', () => {
      it(
        'Then both tools show it the same rebase state, ORIG_HEAD and HEAD',
        async () => {
          // Arrange
          const theirs = freshDir();
          const ours = `${theirs}-ts`;
          for (const dir of [theirs, ours]) {
            setUpRefusal(dir);
            installStartProbe(dir);
          }
          const repo = await openAtEpoch(ours);
          const todo = form === 'faulty' ? [T1, line('pick', TREE), T2] : [T1, T2];

          // Act
          if (form === 'plain') dated(theirs, 'rebase', 'main');
          else {
            gitRebaseTodo(
              theirs,
              'main',
              todo.map((entry) => todoLine(theirs, entry)),
            );
          }
          await refusalOf(() =>
            repo.rebase.run({
              upstream: 'main',
              ...(form === 'plain'
                ? {}
                : {
                    interactive: todo.map((entry) => ({
                      action: entry.verb,
                      oid: resolved(ours, entry),
                    })),
                  }),
            }),
          );

          // Assert
          const seen = readFileSync(path.join(ours, '.git', START_PROBE_OUT), 'utf8');
          expect(seen).toBe(readFileSync(path.join(theirs, '.git', START_PROBE_OUT), 'utf8'));
          expect(seen).toContain('git-rebase-todo.backup');
          expect(seen).toContain('ORIG_HEAD');
          expect(seen).toContain('detached');
        },
        ROW_TIMEOUT,
      );
    });
  });
});

/** The configuration a revision family needs on both sides, plus the exit status git answers it with. */
interface RevisionFamily {
  readonly id: string;
  readonly rev: string;
  readonly config?: ReadonlyArray<readonly [string, string]>;
  readonly dies: boolean;
  /** The refusal tsgit answers with: the todo's fault list, or git's die carried by its own code. */
  readonly code: string;
}

const TRACKS_MAIN: ReadonlyArray<readonly [string, string]> = [
  ['branch.topic.remote', '.'],
  ['branch.topic.merge', 'refs/heads/main'],
];

const REVISION_FAMILIES: ReadonlyArray<RevisionFamily> = [
  {
    id: 'an upstream the branch lacks',
    rev: 'topic@{u}',
    dies: true,
    code: 'BRANCH_MARK_UNRESOLVED',
  },
  {
    id: 'the bare upstream the branch lacks',
    rev: '@{u}',
    dies: true,
    code: 'BRANCH_MARK_UNRESOLVED',
  },
  {
    id: 'a push destination the branch lacks',
    rev: 'topic@{push}',
    dies: true,
    code: 'BRANCH_MARK_UNRESOLVED',
  },
  {
    id: 'an upstream no remote-tracking branch stores',
    rev: 'topic@{u}',
    config: [
      ['branch.topic.remote', 'origin'],
      ['branch.topic.merge', 'refs/heads/main'],
    ],
    dies: true,
    code: 'BRANCH_MARK_UNRESOLVED',
  },
  {
    id: 'a push destination without a tracking branch',
    rev: 'topic@{push}',
    config: TRACKS_MAIN,
    dies: true,
    code: 'BRANCH_MARK_UNRESOLVED',
  },
  {
    id: 'a reflog entry a branch lacks',
    rev: 'topic@{99}',
    dies: true,
    code: 'REFLOG_ENTRY_OUT_OF_RANGE',
  },
  {
    id: 'a reflog entry HEAD lacks',
    rev: 'HEAD@{99}',
    dies: true,
    code: 'REFLOG_ENTRY_OUT_OF_RANGE',
  },
  {
    id: 'an upstream whose branch is gone',
    rev: 'topic@{u}',
    config: [
      ['branch.topic.remote', '.'],
      ['branch.topic.merge', 'refs/heads/gone'],
    ],
    dies: false,
    code: 'REBASE_TODO_INVALID',
  },
  { id: 'a checkout the history lacks', rev: '@{-5}', dies: false, code: 'REBASE_TODO_INVALID' },
  {
    id: 'a message search with no match',
    rev: 'HEAD^{/zzz}',
    dies: false,
    code: 'REBASE_TODO_INVALID',
  },
  {
    id: 'a top-level message search with no match',
    rev: ':/zzz',
    dies: false,
    code: 'REBASE_TODO_INVALID',
  },
  {
    id: 'a path the commit lacks',
    rev: 'topic:no-such-path',
    dies: false,
    code: 'REBASE_TODO_INVALID',
  },
  { id: 'an ancestor beyond the root', rev: 'HEAD~99', dies: false, code: 'REBASE_TODO_INVALID' },
  { id: 'an unknown name', rev: 'nosuch', dies: false, code: 'REBASE_TODO_INVALID' },
  {
    id: 'a previous-checkout reflog of a branch',
    rev: 'topic@{-1}',
    dies: false,
    code: 'REBASE_TODO_INVALID',
  },
];

const FAMILY_TIMEOUT = 120_000;

describe.skipIf(!GIT_AVAILABLE)('rebase todo revision that dies the parse interop', () => {
  describe.each(REVISION_FAMILIES)(
    'Given a todo line naming $id',
    ({ rev, config, dies, code }) => {
      describe('When both tools run it', () => {
        it(
          'Then both refuse alike: a fault or a die, and the same state',
          async () => {
            // Arrange
            const sut = refuseBoth;
            const setup = (dir: string): void => {
              for (const [key, value] of config ?? []) dated(dir, 'config', key, value);
            };

            // Act
            const { theirs, ours, gitResult, data } = await sut([T1, typed('pick', rev)], {
              setup,
            });

            // Assert
            expect(gitResult.exitCode).toBe(dies ? 128 : 1);
            expect(data?.code).toBe(code);
            expect(refusalState(ours)).toEqual(refusalState(theirs));
            expect(refusalState(ours).head).toBe(
              dies ? 'ref: refs/heads/topic\n' : `${oidOf(ours, 'main')}\n`,
            );
          },
          FAMILY_TIMEOUT,
        );
      });
    },
  );

  describe('Given a todo line naming a loose object whose bytes do not inflate', () => {
    describe('When both tools run it', () => {
      it(
        'Then both report the line as faulty and leave the same state',
        async () => {
          // Arrange
          const sut = refuseBoth;
          const corrupt = (dir: string): void => {
            writeFileSync(path.join(dir, 'corrupt-me'), 'corrupt-me\n');
            const oid = dated(dir, 'hash-object', '-w', 'corrupt-me').trim();
            rmSync(path.join(dir, 'corrupt-me'));
            const object = path.join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
            chmodSync(object, 0o644);
            writeFileSync(object, 'garbage');
          };
          const blob = 'eec657130271df75f1e8be337847dbbed5f0fec5';

          // Act
          const { theirs, ours, gitResult, data } = await sut([T1, typed('pick', blob)], {
            setup: corrupt,
          });

          // Assert
          expect(gitResult.exitCode).toBe(1);
          expect(gitResult.stderr).toContain(`error: invalid line 2: pick ${blob}`);
          expect(data).toEqual({
            code: 'REBASE_TODO_INVALID',
            faults: [{ line: 2, action: 'pick', revision: blob, reason: 'missing-object' }],
          });
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        FAMILY_TIMEOUT,
      );
    });
  });

  describe.each(['continue', 'skip', 'abort'] as const)(
    'Given a state git left when a revision died the parse',
    (resume) => {
      describe(`When both tools ${resume}`, () => {
        it(
          'Then both end in the same state',
          async () => {
            // Arrange
            const { theirs, ours } = await refuseBoth([T1, typed('pick', 'topic@{u}')]);

            // Act
            const git = gitResume(theirs, resume);
            const data = await tsgitResume(ours, resume);

            // Assert
            expect(git.exitCode).toBe(resume === 'abort' ? 0 : 128);
            expect(data === undefined).toBe(resume === 'abort');
            expect(refusalState(ours)).toEqual(refusalState(theirs));
          },
          FAMILY_TIMEOUT,
        );
      });
    },
  );

  describe('Given the state git left when a revision died the parse', () => {
    describe('When tsgit aborts it', () => {
      it(
        'Then the result equals git aborting its own twin',
        async () => {
          // Arrange
          const first = await refuseBoth([T1, typed('pick', 'topic@{u}')]);
          const twin = await refuseBoth([T1, typed('pick', 'topic@{u}')]);

          // Act
          const data = await tsgitResume(first.theirs, 'abort');
          gitResume(twin.theirs, 'abort');

          // Assert
          expect(data).toBeUndefined();
          expect(refusalState(first.theirs)).toEqual(refusalState(twin.theirs));
        },
        FAMILY_TIMEOUT,
      );
    });
  });

  describe('Given the state tsgit left when a revision died the parse', () => {
    describe('When git aborts it', () => {
      it(
        'Then the result equals git aborting its own twin',
        async () => {
          // Arrange
          const mine = await refuseBoth([T1, typed('pick', 'topic@{u}')]);
          const twin = await refuseBoth([T1, typed('pick', 'topic@{u}')]);

          // Act
          const git = gitResume(mine.ours, 'abort');
          gitResume(twin.theirs, 'abort');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(refusalState(mine.ours)).toEqual(refusalState(twin.theirs));
        },
        FAMILY_TIMEOUT,
      );
    });
  });
  describe('Given the state a dying revision left and a branch that moved on', () => {
    describe('When both tools abort', () => {
      it(
        'Then the branch returns to the original tip and both log alike',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth([T1, typed('pick', 'topic@{u}')]);
          for (const dir of [theirs, ours]) commitFile(dir, 'extra', 'extra');

          // Act
          const git = gitResume(theirs, 'abort');
          const data = await tsgitResume(ours, 'abort');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(data).toBeUndefined();
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        FAMILY_TIMEOUT,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('rebase abort with HEAD on another branch interop', () => {
  describe('Given an edit stop and a checkout of other', () => {
    describe('When both tools abort', () => {
      it(
        'Then HEAD logs one return and the rebased branch gets no entry, ids included',
        async () => {
          // Arrange
          const { theirs, ours } = await runBoth('main', [
            step('edit', 'topic~1'),
            step('pick', 'topic'),
          ]);
          for (const dir of [theirs, ours]) dated(dir, 'checkout', '-q', 'other');

          // Act
          const git = gitResume(theirs, 'abort');
          const data = await tsgitResume(ours, 'abort');

          // Assert
          expect(git.exitCode).toBe(0);
          expect(data).toBeUndefined();
          expect(refusalState(ours)).toEqual(refusalState(theirs));
          expect(refusalState(ours).head).toBe('ref: refs/heads/topic\n');
        },
        FAMILY_TIMEOUT,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('rebase todo resumed with text after its last line interop', () => {
  describe.each([
    ['a comment', '# tail\n'],
    ['a blank line, a comment and a blank line', '\n# tail\n\n'],
    ['a comment with no final newline', '# tail'],
    ['two comments', '# a\n# b\n'],
  ])('Given a repaired todo ending with %s', (_name, tail) => {
    describe('When both tools continue to its last edit', () => {
      it(
        'Then the live todo and done hold the same bytes',
        async () => {
          // Arrange
          const { theirs, ours } = await refuseBoth(around1(line('pick', TREE)));
          for (const dir of [theirs, ours]) {
            const todo = `edit ${oidOf(dir, 'topic~1')}\nedit ${oidOf(dir, 'topic')}\n${tail}`;
            writeFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo'), todo);
          }

          // Act
          const git = [gitResume(theirs, 'continue'), gitResume(theirs, 'continue')];
          await tsgitResume(ours, 'continue');
          await tsgitResume(ours, 'continue');

          // Assert
          expect(git.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
          expect(refusalState(ours).state['git-rebase-todo']).toBe(tail);
          expect(refusalState(ours)).toEqual(refusalState(theirs));
        },
        FAMILY_TIMEOUT,
      );
    });
  });
});
