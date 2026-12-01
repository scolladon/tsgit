/**
 * Cross-tool interop — REBASE_HEAD across a rebase finish. git unlinks REBASE_HEAD as each
 * todo line starts and never at the finish, so a stop on the last line leaves it behind while
 * a stop on an earlier line does not. Every row replays the same history in a git repository
 * and a tsgit repository, drives both through the same stop, and compares the file's bytes.
 *
 * @proves
 *   surface:        rebase, rebase.continue, rebase.skip, rebase.abort, commit
 *   bucket:         cross-tool-interop
 *   unique:         REBASE_HEAD is deleted per todo line, outlives the finish and blocks no later command, as in git
 *   interopSurface: rebaseMerge, reflog
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Repository } from '../../src/index.node.js';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const ROW_TIMEOUT = 60_000;
const HOOK_OUT = 'post-rewrite-out';
const EPOCH = 1_700_000_000;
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

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, content: string, message: string): void => {
  writeFileSync(path.join(dir, file), content);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', message);
};

const rebaseHead = (dir: string): string | undefined => {
  const file = path.join(dir, '.git', 'REBASE_HEAD');
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

/** Records the post-rewrite input of a rebase, so both tools' rewritten-commit maps compare. */
const installRewriteHook = (dir: string): void => {
  writeFileSync(
    path.join(dir, '.git', 'hooks', 'post-rewrite'),
    `#!/bin/sh\n[ "$1" = rebase ] && cat >> "$(git rev-parse --git-dir)/${HOOK_OUT}"\n`,
    { mode: 0o755 },
  );
};

/** main: base. other: oa rewrites a's first line. side: s. topic: [mid,] oc rewrites it too, then
 *  optionally e (a clean file) after it. */
const setUp = (dir: string, extraLines: ReadonlyArray<string>): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n2\n3\n', 'base');
  dated(dir, 'checkout', '-q', '-b', 'other');
  commitFile(dir, 'a', 'A\n2\n3\n', 'oa');
  dated(dir, 'checkout', '-q', '-b', 'side', 'main');
  commitFile(dir, 's', 's\n', 's');
  dated(dir, 'checkout', '-q', '-b', 'topic', 'main');
  commitFile(dir, 'a', 'C\n2\n3\n', 'oc');
  for (const file of extraLines) commitFile(dir, file, `${file}\n`, file);
  installRewriteHook(dir);
};

const twin = async (extraLines: ReadonlyArray<string>) => {
  const theirs = path.join(root, `git-${extraLines.length}-${Math.random().toString(36).slice(2)}`);
  const ours = `${theirs}-ts`;
  setUp(theirs, extraLines);
  setUp(ours, extraLines);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: ours });
  return { theirs, ours, repo };
};

const resolveConflict = (dirs: ReadonlyArray<string>): void => {
  for (const dir of dirs) {
    writeFileSync(path.join(dir, 'a'), 'R\n2\n3\n');
    dated(dir, 'add', 'a');
  }
};

const todoOf = (dir: string, actions: ReadonlyArray<string>): string =>
  dated(dir, 'rev-list', '--reverse', 'other..topic')
    .trim()
    .split('\n')
    .map((oid, i) => `${actions[i] ?? 'pick'} ${oid} x\n`)
    .join('');

const startGitInteractive = (dir: string, actions: ReadonlyArray<string>): void => {
  const todoFile = `${dir}.todo`;
  writeFileSync(todoFile, todoOf(dir, actions));
  tryRunGitWithExit(['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', 'other'], {
    env: DATED_ENV,
  });
};

const startTsgitInteractive = async (
  repo: Repository,
  dir: string,
  actions: ReadonlyArray<string>,
): Promise<void> => {
  const oids = dated(dir, 'rev-list', '--reverse', 'other..topic').trim().split('\n');
  const interactive = oids.map((oid, i) => ({
    action: (actions[i] ?? 'pick') as 'pick' | 'edit',
    oid,
  }));
  await repo.rebase.run({ upstream: 'other', interactive });
};

const startBoth = async (
  scenario: Scenario,
  { theirs, ours, repo }: Awaited<ReturnType<typeof twin>>,
): Promise<void> => {
  if (scenario.interactive) {
    startGitInteractive(theirs, scenario.actions);
    await startTsgitInteractive(repo, ours, scenario.actions);
    return;
  }
  tryRunGitWithExit(['-C', theirs, 'rebase', 'other'], { env: DATED_ENV });
  await repo.rebase.run({ upstream: 'other' });
};

interface Scenario {
  readonly label: string;
  readonly interactive: boolean;
  readonly actions: ReadonlyArray<string>;
  readonly extra: ReadonlyArray<string>;
  readonly finish: 'continue' | 'skip';
  readonly conflicts: boolean;
}

const LAST_LINE_ROWS: ReadonlyArray<Scenario> = [
  {
    label: 'a flat continue',
    interactive: false,
    actions: [],
    extra: [],
    finish: 'continue',
    conflicts: true,
  },
  {
    label: 'an interactive continue',
    interactive: true,
    actions: ['pick'],
    extra: [],
    finish: 'continue',
    conflicts: true,
  },
  {
    label: 'a flat skip',
    interactive: false,
    actions: [],
    extra: [],
    finish: 'skip',
    conflicts: true,
  },
  {
    label: 'an edit continue',
    interactive: true,
    actions: ['pick', 'edit'],
    extra: ['e'],
    finish: 'continue',
    conflicts: true,
  },
];

const finishBoth = async (scenario: Scenario, theirs: string, ours: string, repo: Repository) => {
  if (scenario.conflicts && scenario.finish === 'continue') resolveConflict([theirs, ours]);
  if (scenario.finish === 'skip') {
    dated(theirs, 'rebase', '--skip');
    await repo.rebase.skip();
    return;
  }
  dated(theirs, 'rebase', '--continue');
  await repo.rebase.continue();
};

/** main: base adds a. other: ox adds x and w. withO: o1 adds y, o2 adds x (empty on other), o3 adds z. */
const setUpEmptyPick = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n2\n3\n', 'base');
  dated(dir, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(dir, 'x'), 'x\n');
  writeFileSync(path.join(dir, 'w'), 'w\n');
  dated(dir, 'add', 'x', 'w');
  dated(dir, 'commit', '-q', '-m', 'ox');
  dated(dir, 'checkout', '-q', '-b', 'withO', 'main');
  for (const file of ['y', 'x', 'z']) commitFile(dir, file, `${file}\n`, `o-${file}`);
  installRewriteHook(dir);
};

const gitMarker = (dir: string, name: string): boolean => existsSync(path.join(dir, '.git', name));

const hookOutput = (dir: string): string =>
  gitMarker(dir, HOOK_OUT) ? readFileSync(path.join(dir, '.git', HOOK_OUT), 'utf8') : '';

/** Both repositories are stopped by git; only the resume differs. */
const stopWithGit = (
  dir: string,
  upstream: string,
  setUpDir: (dir: string) => void,
  todoActions: ReadonlyArray<string>,
  range: string,
): void => {
  setUpDir(dir);
  const todoFile = `${dir}.todo`;
  const oids = dated(dir, 'rev-list', '--reverse', range).trim().split('\n');
  const todo = oids.map((oid, i) => `${todoActions[i] ?? 'pick'} ${oid} # x\n`).join('');
  writeFileSync(todoFile, todo);
  tryRunGitWithExit(['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', upstream], {
    env: DATED_ENV,
  });
};

type Resume = 'continue' | 'skip';

interface StopRow {
  readonly label: string;
  readonly setUpDir: (dir: string) => void;
  readonly upstream: string;
  readonly range: string;
  readonly actions: ReadonlyArray<string>;
  readonly prepare: (dir: string) => void;
  readonly resume: Resume;
}

const noPreparation = (): void => {};

const resolveToHead = (dir: string): void => {
  writeFileSync(path.join(dir, 'a'), 'A\n2\n3\n');
  dated(dir, 'add', 'a');
};

const stageQ = (dir: string): void => {
  writeFileSync(path.join(dir, 'q'), 'q\n');
  dated(dir, 'add', 'q');
};

const EMPTY_PICK = { setUpDir: setUpEmptyPick, upstream: 'other', range: 'other..withO' } as const;
const CONFLICT_LAST = {
  setUpDir: (dir: string) => setUp(dir, []),
  upstream: 'other',
  range: 'other..topic',
} as const;
const CONFLICT = {
  setUpDir: (dir: string) => setUp(dir, ['e']),
  upstream: 'other',
  range: 'other..topic',
} as const;

const STOP_ROWS: ReadonlyArray<StopRow> = [
  {
    ...EMPTY_PICK,
    label: 'an empty pick continued',
    actions: ['pick', 'pick', 'pick'],
    prepare: noPreparation,
    resume: 'continue',
  },
  {
    ...EMPTY_PICK,
    label: 'an empty reword continued',
    actions: ['pick', 'reword', 'pick'],
    prepare: noPreparation,
    resume: 'continue',
  },
  {
    ...EMPTY_PICK,
    label: 'an empty reword skipped',
    actions: ['pick', 'reword', 'pick'],
    prepare: noPreparation,
    resume: 'skip',
  },
  {
    ...EMPTY_PICK,
    label: 'an empty edit with a staged file continued',
    actions: ['pick', 'edit', 'pick'],
    prepare: stageQ,
    resume: 'continue',
  },
  {
    ...CONFLICT,
    label: 'a middle reword conflict resolved to HEAD',
    actions: ['reword', 'pick'],
    prepare: resolveToHead,
    resume: 'continue',
  },
  {
    ...CONFLICT,
    label: 'a middle reword conflict skipped',
    actions: ['reword', 'pick'],
    prepare: noPreparation,
    resume: 'skip',
  },
  {
    ...CONFLICT_LAST,
    label: 'a last-line pick conflict resolved to HEAD',
    actions: ['pick'],
    prepare: resolveToHead,
    resume: 'continue',
  },
];

const setUpEmptyPickWithOe = (dir: string): void => {
  setUpEmptyPick(dir);
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'oe');
};

/** main: base. other: o adds a file. withO: four clean commits p, q, r, t over main. */
const setUpLinear = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n', 'base');
  dated(dir, 'checkout', '-q', '-b', 'other');
  commitFile(dir, 'o', 'o\n', 'o');
  dated(dir, 'checkout', '-q', '-b', 'withO', 'main');
  for (const file of ['p', 'q', 'r', 't']) commitFile(dir, file, `${file}\n`, file);
  installRewriteHook(dir);
};

/** A clean pick after o3, so a meld group ending on o3 is not the rebase's last line. */
const setUpEmptyPickWithV = (dir: string): void => {
  setUpEmptyPick(dir);
  commitFile(dir, 'v', 'v\n', 'ov');
};

const setUpEmptyPickWithO4w = (dir: string): void => {
  setUpEmptyPick(dir);
  commitFile(dir, 'w', 'w\n', 'o4w');
};

/** other also rewrites a's first line (oa); withO adds oc, which conflicts with it, then o4w, empty like o2. */
const setUpEmptyAroundConflict = (dir: string): void => {
  setUpEmptyPick(dir);
  commitFile(dir, 'a', 'C\n2\n3\n', 'oc');
  commitFile(dir, 'w', 'w\n', 'o4w');
  dated(dir, 'checkout', '-q', 'other');
  commitFile(dir, 'a', 'A\n2\n3\n', 'oa');
  dated(dir, 'checkout', '-q', 'withO');
};

/** o5rmz removes z again right after o3, so folding it into o3 leaves o3's parent tree. */
const setUpFixupUndoingPick = (dir: string): void => {
  setUpEmptyPick(dir);
  dated(dir, 'rm', '-q', 'z');
  dated(dir, 'commit', '-q', '-m', 'o5rmz');
};

/** oe is empty by origin; fxw adds w, which other already carries, so folding it into oe changes nothing. */
const setUpFixupOnEmptyBase = (dir: string): void => {
  setUpEmptyPickWithOe(dir);
  commitFile(dir, 'w', 'w\n', 'fxw');
};

const resolveAndStage = (dir: string): void => {
  writeFileSync(path.join(dir, 'a'), 'R\n2\n3\n');
  dated(dir, 'add', 'a');
};

const gitResume = (dir: string, resume: Resume): number =>
  tryRunGitWithExit(['-C', dir, 'rebase', `--${resume}`], { env: DATED_ENV }).exitCode;

const RESUMES: ReadonlyArray<Resume> = ['continue', 'skip'];

const walkFiles = (base: string, rel = ''): ReadonlyArray<string> =>
  readdirSync(path.join(base, rel), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walkFiles(base, path.join(rel, entry.name))
      : [path.join(rel, entry.name)],
  );

const readDirBytes = (dir: string, sub: string): Record<string, string> =>
  Object.fromEntries(
    existsSync(path.join(dir, '.git', sub))
      ? walkFiles(path.join(dir, '.git', sub)).map((f) => [
          f,
          readFileSync(path.join(dir, '.git', sub, f), 'utf8'),
        ])
      : [],
  );

const gitFileBytes = (dir: string, name: string): string | undefined =>
  gitMarker(dir, name) ? readFileSync(path.join(dir, '.git', name), 'utf8') : undefined;

const STOP_STATE_FILES = [
  'CHERRY_PICK_HEAD',
  'REBASE_HEAD',
  'MERGE_MSG',
  'AUTO_MERGE',
  'ORIG_HEAD',
  'HEAD',
  'refs/heads/withO',
  'logs/HEAD',
] as const;

const emptyTwin = async (setUpDir: (dir: string) => void) => {
  const theirs = path.join(root, `git-${Math.random().toString(36).slice(2)}`);
  const ours = `${theirs}-ts`;
  setUpDir(theirs);
  setUpDir(ours);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: ours });
  return { theirs, ours, repo };
};

type TodoAction = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';

const startGitFromTodo = (theirs: string, todo: string): { exitCode: number; stderr: string } => {
  const todoFile = `${theirs}.todo`;
  writeFileSync(todoFile, todo);
  return tryRunGitWithExit(
    ['-C', theirs, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', 'other'],
    { env: DATED_ENV },
  );
};

const withOOids = (dir: string): ReadonlyArray<string> =>
  dated(dir, 'rev-list', '--reverse', 'other..withO').trim().split('\n');

const interactiveOf = (oids: ReadonlyArray<string>, actions: ReadonlyArray<TodoAction>) =>
  oids.map((oid, i) => {
    const action = actions[i] ?? 'pick';
    return action === 'reword' ? { action, oid, message: 'o2' } : { action, oid };
  });

const todoWithSubjects = (dir: string, actions: ReadonlyArray<TodoAction>): string =>
  dated(dir, 'log', '--reverse', '--format=%H %s', 'other..withO')
    .trim()
    .split('\n')
    .map((line, i) => `${actions[i] ?? 'pick'} ${line.replace(' ', ' # ')}\n`)
    .join('');

const startEmptyBoth = async (
  { theirs, ours, repo }: Awaited<ReturnType<typeof emptyTwin>>,
  actions: ReadonlyArray<TodoAction>,
) => {
  const git = startGitFromTodo(theirs, todoWithSubjects(theirs, actions));
  const result = await repo.rebase.run({
    upstream: 'other',
    interactive: interactiveOf(withOOids(ours), actions),
  });
  return { git, result };
};

/** git backs up the todo it generated before the editor ran (every line `pick`); tsgit backs up the
 *  instructions it was given, so the backup is compared only where the two todos agree: all-pick. */
const withoutTodoBackup = (
  bytes: Record<string, string>,
  actions: ReadonlyArray<string>,
): Record<string, string> =>
  actions.every((action) => action === 'pick')
    ? bytes
    : Object.fromEntries(
        Object.entries(bytes).filter(([name]) => name !== 'git-rebase-todo.backup'),
      );

const expectSameStop = (
  { theirs, ours }: { theirs: string; ours: string },
  actions: ReadonlyArray<string>,
): void => {
  expect(withoutTodoBackup(readDirBytes(ours, 'rebase-merge'), actions)).toEqual(
    withoutTodoBackup(readDirBytes(theirs, 'rebase-merge'), actions),
  );
  for (const name of STOP_STATE_FILES) {
    expect(gitFileBytes(ours, name), name).toBe(gitFileBytes(theirs, name));
  }
};

interface PolicyRow {
  readonly label: string;
  readonly empty: 'drop' | 'keep';
  readonly interactive: boolean;
  /** Each resume `continue`s; `resolve` first stages the conflict's resolution. */
  readonly resumes: ReadonlyArray<'plain' | 'resolve'>;
}

const POLICY_ROWS: ReadonlyArray<PolicyRow> = [
  { label: 'flat --empty=keep', empty: 'keep', interactive: false, resumes: ['resolve'] },
  { label: 'flat --empty=drop', empty: 'drop', interactive: false, resumes: ['resolve'] },
  {
    label: 'interactive --empty=keep',
    empty: 'keep',
    interactive: true,
    resumes: ['plain', 'resolve'],
  },
  {
    label: 'interactive --empty=drop',
    empty: 'drop',
    interactive: true,
    resumes: ['plain', 'resolve'],
  },
];

const FINISHED_FILES = [
  'HEAD',
  'refs/heads/withO',
  'logs/HEAD',
  'REBASE_HEAD',
  'AUTO_MERGE',
] as const;

/** git starts the rebase: an interactive one edits its first line, so the first stop is not the conflict. */
const startGitWithPolicy = (dir: string, row: PolicyRow): void => {
  const todoFile = `${dir}.todo`;
  writeFileSync(todoFile, todoWithSubjects(dir, row.interactive ? ['edit'] : []));
  const editor = row.interactive
    ? ['-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i']
    : ['rebase'];
  tryRunGitWithExit(['-C', dir, ...editor, `--empty=${row.empty}`, 'other'], { env: DATED_ENV });
};

const LATER = EPOCH + 1_000;
const LATER_COMMITTER = {
  ...DATED_ENV,
  GIT_COMMITTER_NAME: 'B',
  GIT_COMMITTER_EMAIL: 'b@x',
  GIT_COMMITTER_DATE: `${LATER} +0000`,
};

/** Both repositories end up with a new committer identity and a later clock, the commit's author
 *  staying whoever the picked commit named. */
const switchIdentity = (dirs: ReadonlyArray<string>): void => {
  vi.setSystemTime(LATER * 1000);
  for (const dir of dirs) {
    dated(dir, 'config', 'user.name', 'B');
    dated(dir, 'config', 'user.email', 'b@x');
  }
};

const commitAtStop = (dir: string): void => {
  runGit(['-C', dir, 'commit', '-q', '--allow-empty', '--no-edit'], { env: LATER_COMMITTER });
};

const headCommitBytes = (dir: string): string => dated(dir, 'cat-file', 'commit', 'HEAD');

const headReflogSubjects = (dir: string): string => dated(dir, 'reflog', '--format=%gs');

const LAST_REFLOG_ENTRIES = 4;

const expectSameHistory = (ours: string, theirs: string): void => {
  expect(dated(ours, 'log', '--format=%H %an %s')).toBe(dated(theirs, 'log', '--format=%H %an %s'));
  expect(dated(ours, 'reflog', '--format=%gs', `-${LAST_REFLOG_ENTRIES}`)).toBe(
    dated(theirs, 'reflog', '--format=%gs', `-${LAST_REFLOG_ENTRIES}`),
  );
};

const EMPTY_STOP_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly actions: ReadonlyArray<TodoAction>;
}> = [
  { label: 'a pick', actions: ['pick', 'pick', 'pick'] },
  { label: 'a reword', actions: ['pick', 'reword', 'pick'] },
  { label: 'an edit', actions: ['pick', 'edit', 'pick'] },
  { label: 'the first line', actions: ['drop', 'pick', 'pick'] },
];

const MELD_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly setUpDir: (dir: string) => void;
  readonly actions: ReadonlyArray<TodoAction>;
}> = [
  { label: 'a squash', setUpDir: setUpEmptyPick, actions: ['pick', 'squash'] },
  { label: 'a fixup', setUpDir: setUpEmptyPick, actions: ['pick', 'fixup'] },
  {
    label: 'a commit empty by origin',
    setUpDir: setUpEmptyPickWithOe,
    actions: ['pick', 'drop', 'pick', 'pick'],
  },
];

const FIXUP_STOP_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly setUpDir: (dir: string) => void;
  readonly actions: ReadonlyArray<TodoAction>;
}> = [
  {
    label: 'a fixup',
    setUpDir: setUpFixupUndoingPick,
    actions: ['pick', 'drop', 'pick', 'fixup'],
  },
  {
    label: 'a squash',
    setUpDir: setUpFixupUndoingPick,
    actions: ['pick', 'drop', 'pick', 'squash'],
  },
  {
    label: 'a fixup onto an originally empty base',
    setUpDir: setUpFixupOnEmptyBase,
    actions: ['drop', 'drop', 'pick', 'pick', 'fixup'],
  },
];

const stagedChanges = (dir: string): string => dated(dir, 'diff', '--cached', '--name-status');

const BAD_KEYS = [
  {
    key: 'status.renames',
    value: 'bogus',
    code: 'CONFIG_BAD_BOOLEAN_VALUE',
    fatal: "bad boolean config value 'bogus' for 'status.renames'",
  },
  {
    key: 'status.renamelimit',
    value: 'abc',
    code: 'CONFIG_BAD_NUMERIC_VALUE',
    fatal: "bad numeric config value 'abc' for 'status.renamelimit'",
  },
  {
    key: 'diff.ignoreSubmodules',
    value: 'bogus',
    code: 'CONFIG_INVALID_ENUM_VALUE',
    fatal: 'bad --ignore-submodules argument: bogus',
  },
] as const;

const refusalData = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await run();
  } catch (err) {
    return (err as { data: Record<string, unknown> }).data;
  }
  throw new Error('expected a refusal');
};

const continueExit = async (run: () => Promise<unknown>): Promise<number> => {
  try {
    await run();
    return 0;
  } catch {
    return 1;
  }
};

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-rebase-head-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(!GIT_AVAILABLE)('rebase REBASE_HEAD lifetime interop', () => {
  describe.each(LAST_LINE_ROWS)('Given a last-line stop finished by $label', (scenario) => {
    describe('When both tools finish it', () => {
      it(
        'Then REBASE_HEAD bytes match git and both tools then merge a branch',
        async () => {
          // Arrange
          const fixture = await twin(scenario.extra);
          const { theirs, ours, repo } = fixture;
          await startBoth(scenario, fixture);
          const edit = scenario.actions.includes('edit');
          if (edit) {
            // the conflict stop precedes the edit stop: resolve and continue to reach it
            resolveConflict([theirs, ours]);
            dated(theirs, 'rebase', '--continue');
            await repo.rebase.continue();
          }

          // Act
          await finishBoth({ ...scenario, conflicts: !edit }, theirs, ours, repo);
          const merged = tryRunGitWithExit(['-C', theirs, 'merge', '-q', '--no-edit', 'side'], {
            env: DATED_ENV,
          });
          const result = await repo.merge.run({ rev: 'side' });

          // Assert
          expect(rebaseHead(ours)).toBe(rebaseHead(theirs));
          expect(merged.exitCode).toBe(0);
          expect(result.kind).not.toBe('conflict');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { label: 'squash, squash', actions: ['pick', 'pick', 'squash', 'squash'] },
    { label: 'pick, squash', actions: ['pick', 'pick', 'pick', 'squash'] },
    { label: 'squash, fixup', actions: ['pick', 'pick', 'squash', 'fixup'] },
    { label: 'fixup, fixup', actions: ['pick', 'pick', 'fixup', 'fixup'] },
    { label: 'squash, then a pick', actions: ['pick', 'pick', 'squash', 'pick'] },
    { label: 'squash, squash, then a drop', actions: ['pick', 'squash', 'squash', 'drop'] },
  ] as ReadonlyArray<{ label: string; actions: ReadonlyArray<TodoAction> }>)(
    'Given an interactive rebase whose todo ends $label',
    ({ actions }) => {
      describe('When both tools run it to the end', () => {
        it(
          'Then REBASE_HEAD, the commits and post-rewrite match git',
          async () => {
            // Arrange
            const { theirs, ours, repo } = await emptyTwin(setUpLinear);
            const interactive = interactiveOf(withOOids(ours), actions);

            // Act
            const git = startGitFromTodo(theirs, todoWithSubjects(theirs, actions));
            const result = await repo.rebase.run({ upstream: 'other', interactive });

            // Assert
            expect(git.exitCode).toBe(0);
            expect(result.kind).toBe('rebased');
            expect(rebaseHead(ours)).toBe(rebaseHead(theirs));
            expectSameHistory(ours, theirs);
            expect(hookOutput(ours)).toBe(hookOutput(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a conflict stop on a middle line', () => {
    describe('When both tools continue to the end', () => {
      it(
        'Then neither has REBASE_HEAD',
        async () => {
          // Arrange
          const fixture = await twin(['e']);
          const { theirs, ours, repo } = fixture;
          await startBoth(
            {
              label: 'mid',
              interactive: false,
              actions: [],
              extra: ['e'],
              finish: 'continue',
              conflicts: true,
            },
            fixture,
          );
          resolveConflict([theirs, ours]);

          // Act
          dated(theirs, 'rebase', '--continue');
          await repo.rebase.continue();

          // Assert
          expect(rebaseHead(theirs)).toBeUndefined();
          expect(rebaseHead(ours)).toBeUndefined();
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(STOP_ROWS)('Given a git stop on $label', (row) => {
    describe('When git resumes one copy and tsgit the other', () => {
      it(
        'Then the resumed state, tree and post-rewrite input match git and no stop marker stays',
        async () => {
          // Arrange
          const theirs = path.join(root, `git-${Math.random().toString(36).slice(2)}`);
          const ours = `${theirs}-ts`;
          for (const dir of [theirs, ours]) {
            stopWithGit(dir, row.upstream, row.setUpDir, row.actions, row.range);
            row.prepare(dir);
          }
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const repo = await openRepository({ cwd: ours });

          // Act
          dated(theirs, 'rebase', `--${row.resume}`);
          await (row.resume === 'skip' ? repo.rebase.skip() : repo.rebase.continue());

          // Assert
          expect(gitMarker(ours, 'CHERRY_PICK_HEAD')).toBe(gitMarker(theirs, 'CHERRY_PICK_HEAD'));
          expect(gitMarker(ours, 'MERGE_MSG')).toBe(gitMarker(theirs, 'MERGE_MSG'));
          expect(gitMarker(ours, 'CHERRY_PICK_HEAD')).toBe(false);
          expect(gitMarker(ours, 'MERGE_MSG')).toBe(false);
          expect(dated(ours, 'rev-parse', 'HEAD^{tree}')).toBe(
            dated(theirs, 'rev-parse', 'HEAD^{tree}'),
          );
          expect(hookOutput(theirs)).not.toBe('');
          expect(hookOutput(ours)).toBe(hookOutput(theirs));
          expectSameHistory(ours, theirs);
        },
        ROW_TIMEOUT,
      );
    });
  });
  describe.each(EMPTY_STOP_ROWS)('Given a pick that became empty on $label', ({ actions }) => {
    describe('When both tools run the rebase', () => {
      it(
        'Then tsgit returns empty and the stop state matches git byte for byte',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPick);

          // Act
          const { git, result } = await startEmptyBoth(fixture, actions);

          // Assert
          expect(git.exitCode).toBe(1);
          expect(result.kind).toBe('empty');
          expectSameStop(fixture, actions);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(MELD_ROWS)(
    'Given $label over a pick that became empty',
    ({ setUpDir, actions }) => {
      describe('When both tools run the rebase', () => {
        it(
          'Then both finish with the same tree and commit count',
          async () => {
            // Arrange
            const fixture = await emptyTwin(setUpDir);
            const { theirs, ours } = fixture;

            // Act
            const { git, result } = await startEmptyBoth(fixture, actions);

            // Assert
            expect(git.exitCode).toBe(0);
            expect(result.kind).toBe('rebased');
            expect(dated(ours, 'rev-parse', 'HEAD^{tree}')).toBe(
              dated(theirs, 'rev-parse', 'HEAD^{tree}'),
            );
            expect(dated(ours, 'rev-list', '--count', 'HEAD')).toBe(
              dated(theirs, 'rev-list', '--count', 'HEAD'),
            );
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each(FIXUP_STOP_ROWS)('Given $label that empties its group', ({ setUpDir, actions }) => {
    describe('When both tools run the rebase', () => {
      it(
        'Then tsgit returns empty and the stop state, index and HEAD match git',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpDir);
          const { theirs, ours } = fixture;

          // Act
          const { git, result } = await startEmptyBoth(fixture, actions);

          // Assert
          expect(git.exitCode).toBe(1);
          expect(result.kind).toBe('empty');
          expectSameStop(fixture, actions);
          expect(stagedChanges(ours)).toBe(stagedChanges(theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe.each(RESUMES)('When both tools %s the stop', (resume) => {
      it(
        'Then the amended or kept commit, the tree and post-rewrite input match git',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpDir);
          const { theirs, ours, repo } = fixture;
          await startEmptyBoth(fixture, actions);

          // Act
          const gitExit = gitResume(theirs, resume);
          const result = await (resume === 'skip' ? repo.rebase.skip() : repo.rebase.continue());

          // Assert
          expect(gitExit).toBe(0);
          expect(result.kind).toBe('rebased');
          expect(headCommitBytes(ours)).toBe(headCommitBytes(theirs));
          expect(dated(ours, 'rev-parse', 'HEAD^{tree}')).toBe(
            dated(theirs, 'rev-parse', 'HEAD^{tree}'),
          );
          expect(hookOutput(ours)).toBe(hookOutput(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(BAD_KEYS)('Given $key malformed after setup', ({ key, value, code, fatal }) => {
    describe('When both tools reach the empty stop', () => {
      it(
        'Then git dies with the fatal, tsgit refuses with the key, the stop state is equal and continue exits alike',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPick);
          const { theirs, ours, repo } = fixture;
          const todo = todoWithSubjects(theirs, []);
          const interactive = interactiveOf(withOOids(ours), []);
          for (const dir of [theirs, ours]) dated(dir, 'config', key, value);

          // Act
          const git = startGitFromTodo(theirs, todo);
          const data = await refusalData(() => repo.rebase.run({ upstream: 'other', interactive }));
          const gitContinue = tryRunGitWithExit(['-C', theirs, 'rebase', '--continue'], {
            env: DATED_ENV,
          });
          const tsgitContinue = await continueExit(() => repo.rebase.continue());

          // Assert
          expect(git.exitCode).toBe(1);
          expect(git.stderr).toContain(fatal);
          expect(data).toMatchObject({ code, key: key.toLowerCase() });
          expectSameStop(fixture, []);
          expect(gitContinue.exitCode).toBe(0);
          expect(tsgitContinue).toBe(0);
          expect(gitMarker(ours, 'rebase-merge')).toBe(false);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(RESUMES)(
    'Given tsgit and git both stopped on an empty pick before another, When %s',
    (resume) => {
      it(
        'Then both stop empty again at the later pick with equal state',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPickWithO4w);
          const { theirs, repo } = fixture;
          await startEmptyBoth(fixture, []);

          // Act
          const gitExit = gitResume(theirs, resume);
          const result = await (resume === 'skip' ? repo.rebase.skip() : repo.rebase.continue());

          // Assert
          expect(gitExit).toBe(1);
          expect(result.kind).toBe('empty');
          expectSameStop(fixture, []);
        },
        ROW_TIMEOUT,
      );
    },
  );

  describe.each(RESUMES)(
    'Given git stopped on an empty pick before another, When tsgit %ss',
    (resume) => {
      it(
        'Then tsgit stops empty again at the later pick as git does',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPickWithO4w);
          const { theirs, ours, repo } = fixture;
          const todo = todoWithSubjects(theirs, []);
          startGitFromTodo(theirs, todo);
          startGitFromTodo(ours, todo);

          // Act
          const gitExit = gitResume(theirs, resume);
          const result = await (resume === 'skip' ? repo.rebase.skip() : repo.rebase.continue());

          // Assert
          expect(gitExit).toBe(1);
          expect(result.kind).toBe('empty');
          expectSameStop(fixture, []);
        },
        ROW_TIMEOUT,
      );
    },
  );

  describe('Given an empty stop, a conflict, then another empty pick', () => {
    describe('When both tools skip, resolve and continue', () => {
      it(
        'Then both stop empty at the later pick with equal state',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyAroundConflict);
          const { theirs, ours, repo } = fixture;
          await startEmptyBoth(fixture, []);
          gitResume(theirs, 'skip');
          const conflict = await repo.rebase.skip();
          resolveAndStage(theirs);
          resolveAndStage(ours);

          // Act
          const gitExit = gitResume(theirs, 'continue');
          const result = await repo.rebase.continue();

          // Assert
          expect(conflict.kind).toBe('conflict');
          expect(gitExit).toBe(1);
          expect(result.kind).toBe('empty');
          expectSameStop(fixture, []);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given the empty stop', () => {
    describe('When both tools start a merge and a rebase', () => {
      it(
        'Then git and tsgit refuse both, naming the cherry-pick and the rebase',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPick);
          const { theirs, repo } = fixture;
          await startEmptyBoth(fixture, ['pick', 'pick', 'pick']);

          // Act
          const gitMerge = tryRunGitWithExit(['-C', theirs, 'merge', 'other'], { env: DATED_ENV });
          const gitRebase = tryRunGitWithExit(['-C', theirs, 'rebase', 'other'], {
            env: DATED_ENV,
          });
          const merge = await refusalData(() => repo.merge.run({ rev: 'other' }));
          const rebase = await refusalData(() => repo.rebase.run({ upstream: 'other' }));

          // Assert
          expect(gitMerge.exitCode).toBe(128);
          expect(gitMerge.stderr).toContain('You have not concluded your cherry-pick');
          expect(gitRebase.stderr).toContain('already a rebase-merge directory');
          expect(merge).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' });
          expect(rebase).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'rebase' });
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['tsgit', 'git'] as const)(
    'Given the empty stop made by %s, When tsgit commits another identity and continues',
    (stopper) => {
      it(
        'Then the commit keeps the picked author, logs commit (rebase) and post-rewrite maps the pick to it, as git does',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPick);
          const { theirs, ours, repo } = fixture;
          if (stopper === 'tsgit') await startEmptyBoth(fixture, []);
          else for (const dir of [theirs, ours]) startGitFromTodo(dir, todoWithSubjects(dir, []));
          switchIdentity([theirs, ours]);

          // Act
          commitAtStop(theirs);
          await repo.commit({ message: '', allowEmpty: true });
          const stopCommit = { theirs: headCommitBytes(theirs), ours: headCommitBytes(ours) };
          runGit(['-C', theirs, 'rebase', '--continue'], { env: LATER_COMMITTER });
          await repo.rebase.continue();

          // Assert
          expect(stopCommit.ours).toBe(stopCommit.theirs);
          expect(stopCommit.ours).toContain('author A <a@x> 1700000000 +0000');
          expect(stopCommit.ours).toContain('committer B <b@x> 1700001000 +0000');
          expect(headReflogSubjects(ours)).toContain('commit (rebase): o-x');
          expect(
            headReflogSubjects(ours)
              .split('\n')
              .filter((l) => l.startsWith('commit')),
          ).toEqual(
            headReflogSubjects(theirs)
              .split('\n')
              .filter((l) => l.startsWith('commit')),
          );
          expect(hookOutput(ours)).toBe(hookOutput(theirs));
        },
        ROW_TIMEOUT,
      );
    },
  );

  describe('Given a cherry-pick conflict resolved by a committer other than the picked author', () => {
    describe('When both tools commit it', () => {
      it(
        'Then the author is the picked commit, the committer the new identity and the reflog commit (cherry-pick)',
        async () => {
          // Arrange
          const { theirs, ours, repo } = await twin([]);
          tryRunGitWithExit(['-C', theirs, 'cherry-pick', 'other'], { env: DATED_ENV });
          await repo.cherryPick.run({ commits: ['other'] });
          resolveConflict([theirs, ours]);
          switchIdentity([theirs, ours]);

          // Act
          runGit(['-C', theirs, 'commit', '-q', '--no-edit', '--cleanup=strip'], {
            env: LATER_COMMITTER,
          });
          await repo.commit({ message: '' });

          // Assert
          expect(headCommitBytes(ours)).toBe(headCommitBytes(theirs));
          expect(headCommitBytes(ours)).toContain('author A <a@x> 1700000000 +0000');
          expect(headReflogSubjects(ours)).toBe(headReflogSubjects(theirs));
          expect(headReflogSubjects(ours)).toContain('commit (cherry-pick): oa');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given an am in progress beside a rebase-merge directory', () => {
    describe('When both tools start a rebase', () => {
      it(
        'Then git dies 128 naming am and tsgit refuses with the am operation',
        async () => {
          // Arrange
          const { theirs, ours, repo } = await twin([]);
          for (const dir of [theirs, ours]) {
            mkdirSync(path.join(dir, '.git', 'rebase-apply'));
            writeFileSync(path.join(dir, '.git', 'rebase-apply', 'applying'), '');
            mkdirSync(path.join(dir, '.git', 'rebase-merge'));
          }

          // Act
          const git = tryRunGitWithExit(['-C', theirs, 'rebase', 'other'], { env: DATED_ENV });
          const refusal = await repo.rebase.run({ upstream: 'other' }).then(
            () => undefined,
            (err: { readonly data: unknown }) => err.data,
          );

          // Assert
          expect(git.exitCode).toBe(128);
          expect(git.stderr).toContain("It looks like 'git am' is in progress. Cannot rebase.");
          expect(refusal).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'am' });
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { label: 'edit', actions: ['edit', 'edit', 'pick'] },
    { label: 'squash', actions: ['edit', 'squash', 'pick'] },
    { label: 'fixup', actions: ['edit', 'fixup', 'pick'] },
    { label: 'last squash', actions: ['edit', 'squash', 'drop'] },
    { label: 'last fixup', actions: ['edit', 'fixup', 'drop'] },
    {
      label: 'squash then squash',
      actions: ['edit', 'squash', 'squash', 'pick'],
      setUpDir: setUpEmptyPickWithV,
    },
    {
      label: 'squash then fixup',
      actions: ['edit', 'squash', 'fixup', 'pick'],
      setUpDir: setUpEmptyPickWithV,
    },
  ] as ReadonlyArray<{
    label: string;
    actions: ReadonlyArray<TodoAction>;
    setUpDir?: (dir: string) => void;
  }>)(
    'Given a git --empty=drop rebase -i stopped before an emptied $label line',
    ({ label, actions, setUpDir = setUpEmptyPick }) => {
      describe('When both tools resume it to the end', () => {
        it(
          'Then the line is dropped as git does: same stops, commits, reflog and post-rewrite',
          async () => {
            // Arrange
            const { theirs, ours, repo } = await emptyTwin(setUpDir);
            for (const dir of [theirs, ours]) {
              writeFileSync(`${dir}.todo`, todoWithSubjects(dir, actions));
              tryRunGitWithExit(
                [
                  '-C',
                  dir,
                  '-c',
                  `sequence.editor=cp ${dir}.todo`,
                  'rebase',
                  '-i',
                  '--empty=drop',
                  'other',
                ],
                { env: DATED_ENV },
              );
            }

            // Act
            const git = gitResume(theirs, 'continue');
            const result = await repo.rebase.continue();
            const stopped = gitMarker(theirs, 'rebase-merge');
            if (stopped) expectSameStop({ theirs, ours }, actions);
            if (stopped) gitResume(theirs, 'continue');
            if (stopped) await repo.rebase.continue();

            // Assert
            expect(git).toBe(0);
            expect(stopped).toBe(label === 'edit');
            expect(result.kind).toBe(stopped ? 'stopped' : 'rebased');
            expect(gitMarker(ours, 'rebase-merge')).toBe(false);
            expect(gitMarker(theirs, 'rebase-merge')).toBe(false);
            for (const name of FINISHED_FILES) {
              expect(gitFileBytes(ours, name), name).toBe(gitFileBytes(theirs, name));
            }
            expect(hookOutput(theirs)).not.toBe('');
            expect(hookOutput(ours)).toBe(hookOutput(theirs));
            expectSameHistory(ours, theirs);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each(POLICY_ROWS)('Given a git $label rebase stopped at a conflict', (row) => {
    describe('When both tools resume it to the end', () => {
      it(
        'Then the empty picks are handled as git does: same commits, reflog and post-rewrite',
        async () => {
          // Arrange
          const { theirs, ours, repo } = await emptyTwin(setUpEmptyAroundConflict);
          for (const dir of [theirs, ours]) startGitWithPolicy(dir, row);

          // Act
          for (const phase of row.resumes) {
            if (phase === 'resolve') resolveConflict([theirs, ours]);
            gitResume(theirs, 'continue');
            await repo.rebase.continue();
          }

          // Assert
          expect(gitMarker(ours, 'rebase-merge')).toBe(false);
          expect(gitMarker(theirs, 'rebase-merge')).toBe(false);
          for (const name of FINISHED_FILES) {
            expect(gitFileBytes(ours, name), name).toBe(gitFileBytes(theirs, name));
          }
          expect(hookOutput(ours)).toBe(hookOutput(theirs));
          expectSameHistory(ours, theirs);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['git', 'tsgit'] as const)('Given the empty stop made by %s', (stopper) => {
    describe('When git aborts one copy and tsgit the other', () => {
      it(
        'Then the refs, reflogs and stop state match git and rebase-merge is gone',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPick);
          const { theirs, ours, repo } = fixture;
          if (stopper === 'tsgit') await startEmptyBoth(fixture, []);
          else for (const dir of [theirs, ours]) startGitFromTodo(dir, todoWithSubjects(dir, []));

          // Act
          dated(theirs, 'rebase', '--abort');
          await repo.rebase.abort();

          // Assert
          expect(gitMarker(ours, 'rebase-merge')).toBe(false);
          expect(gitMarker(theirs, 'rebase-merge')).toBe(false);
          for (const name of [...STOP_STATE_FILES, 'logs/refs/heads/withO']) {
            expect(gitFileBytes(ours, name), name).toBe(gitFileBytes(theirs, name));
          }
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(RESUMES)(
    'Given an empty pick followed by a squash into it, When both tools %s the stop',
    (resume) => {
      it(
        'Then the final commit, the count, the reflog tail and post-rewrite input match git',
        async () => {
          // Arrange
          const fixture = await emptyTwin(setUpEmptyPick);
          const { theirs, ours, repo } = fixture;
          await startEmptyBoth(fixture, ['pick', 'pick', 'squash']);

          // Act
          const gitExit = gitResume(theirs, resume);
          const result = await (resume === 'skip' ? repo.rebase.skip() : repo.rebase.continue());

          // Assert
          expect(gitExit).toBe(0);
          expect(result.kind).toBe('rebased');
          expect(headCommitBytes(ours)).toBe(headCommitBytes(theirs));
          expect(dated(ours, 'rev-list', '--count', 'HEAD')).toBe(
            dated(theirs, 'rev-list', '--count', 'HEAD'),
          );
          expectSameHistory(ours, theirs);
          expect(hookOutput(ours)).toBe(hookOutput(theirs));
        },
        ROW_TIMEOUT,
      );
    },
  );
});
