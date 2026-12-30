/**
 * Cross-tool `rebase --rebase-merges` interop: both tools rebase byte-identical
 * fixtures under a pinned clock, so the recreated commits, the merge, the refs,
 * the reflogs and the `.git/rebase-merge/` stop state compare byte for byte.
 *
 * @writes
 *   surface: rebase
 *   kind:    byte-identical
 *   format:  rebase-merge-state
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         a --rebase-merges rebase recreates merges, labels and resets exactly as git does, through a conflicted merge and its continue, skip or abort
 *   interopSurface: rebaseMerge, reflog
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  type RebaseResult,
  type RebaseRunInput,
  rebaseAbort,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../src/application/commands/rebase.js';
import type { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, git, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import { withMergeFileLabelsNamed } from './merge-file-labels.js';
import { MARKING_DRIVER, twinState } from './merge-twin-fixtures.js';
import {
  indexState,
  listing,
  OK,
  type Outcome,
  outcomeOfGitStderr,
  outcomeOfTsgitRefusal,
} from './occupant-displacement-fixtures.js';
import {
  clearHookFlags,
  installHookLog,
  installPostRewriteLog,
  readHookLog,
  rewriteGroups,
  setHookFlag,
  truncateHookLog,
} from './rebase-hook-log.js';
import {
  ABORT_ROWS,
  type AbortRow,
  buildStoppedMerge,
  entriesOf,
} from './stopped-state-fixtures.js';
import { REBASE_MERGES_RESET_PINS } from './stopped-state-pins.js';

const EPOCH = 1_700_000_000;
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
};
const STOP_FILES = [
  'done',
  'git-rebase-todo',
  'git-rebase-todo.backup',
  'message',
  'author-script',
  'stopped-sha',
  'refs-to-delete',
  'msgnum',
  'end',
  'rewritten-list',
  'patch',
  'onto',
  'orig-head',
  'head-name',
];

let root: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, body = `${file}\n`): void => {
  writeFileSync(path.join(dir, file), body);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', file);
};

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-rebase-merges-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

type Shape = (dir: string) => void;

/** topic: c1, side s1 off c1, c2, merge of side, c3; main advances with u1 unless told not to. */
const forked =
  (
    opts: {
      conflict?: boolean;
      advanceMain?: boolean;
      upstreamFile?: string;
      mergeIsTip?: boolean;
      sideOffC2?: boolean;
    } = {},
  ): Shape =>
  (dir) => {
    commitFile(dir, 'base');
    dated(dir, 'checkout', '-q', '-b', 'topic');
    commitFile(dir, 'c1');
    if (opts.sideOffC2 === true) {
      commitFile(dir, 'c2', 't\n');
    }
    dated(dir, 'checkout', '-q', '-b', 'side');
    commitFile(dir, 'y', 's\n');
    dated(dir, 'checkout', '-q', 'topic');
    if (opts.sideOffC2 !== true) commitFile(dir, opts.conflict === true ? 'y' : 'c2', 't\n');
    tryRunGitWithExit(
      ['-C', dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic"],
      {
        env: DATED_ENV,
      },
    );
    if (opts.conflict === true) {
      writeFileSync(path.join(dir, 'y'), 'st\n');
      dated(dir, 'add', 'y');
      dated(dir, 'commit', '-q', '--no-edit');
    }
    if (opts.mergeIsTip !== true) commitFile(dir, 'c3');
    if (opts.advanceMain === false) return;
    dated(dir, 'checkout', '-q', 'main');
    commitFile(dir, opts.upstreamFile ?? 'u1', 's\n');
    dated(dir, 'checkout', '-q', 'topic');
  };

/** main: base, m1, u1; side s1 off m1; topic c1 off base merges side — s1's block is a cousin. */
const cousin: Shape = (dir) => {
  commitFile(dir, 'base');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 'c1');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'm1');
  dated(dir, 'checkout', '-q', '-b', 'side');
  commitFile(dir, 's1');
  dated(dir, 'checkout', '-q', 'topic');
  dated(dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic");
  dated(dir, 'branch', '-q', '-D', 'side');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'u1');
  dated(dir, 'checkout', '-q', 'topic');
};

/** Runs git with its own commit date, so a criss-cross's merge bases order the same in both tools. */
const datedAt = (dir: string, seconds: number, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], {
    env: {
      ...DATED_ENV,
      GIT_AUTHOR_DATE: `${seconds} +0000`,
      GIT_COMMITTER_DATE: `${seconds} +0000`,
    },
  });

const commitFileAt = (dir: string, seconds: number, file: string, body: string): void => {
  writeFileSync(path.join(dir, file), body);
  datedAt(dir, seconds, 'add', file);
  datedAt(dir, seconds, 'commit', '-q', '-m', file);
};

/**
 * O sets f; main gains u. The topic's m1 and the side's d1 cross-merge into each
 * other, the topic edits f on its merge, and the topic then merges the side's
 * merge: the two heads share two merge bases, m1 and d1. `sideEdit` is a later
 * side commit on f; without it the topic's edit merges cleanly.
 */
const crissCross =
  (sideEdit?: string, order: 'm-older' | 'd-older' = 'm-older'): Shape =>
  (dir) => {
    const [mDate, dDate] = order === 'm-older' ? [EPOCH + 2, EPOCH + 3] : [EPOCH + 3, EPOCH + 2];
    commitFileAt(dir, EPOCH + 1, 'f', '1\nO\n3\n');
    datedAt(dir, EPOCH + 1, 'checkout', '-q', '-b', 'side');
    commitFileAt(dir, dDate, 'g', 'g\n');
    datedAt(dir, EPOCH + 1, 'checkout', '-q', '-b', 'topic', 'main');
    commitFileAt(dir, mDate, 'f', '1\nX\n3\n');
    datedAt(dir, EPOCH + 4, 'merge', '-q', '--no-ff', 'side', '-m', 'topic takes side');
    datedAt(dir, EPOCH + 4, 'checkout', '-q', 'side');
    datedAt(dir, EPOCH + 5, 'merge', '-q', '--no-ff', 'topic~1', '-m', 'side takes topic');
    if (sideEdit !== undefined) commitFileAt(dir, EPOCH + 6, 'f', sideEdit);
    datedAt(dir, EPOCH + 6, 'checkout', '-q', 'topic');
    commitFileAt(dir, EPOCH + 7, 'f', '1\nY\n3\n');
    tryRunGitWithExit(
      ['-C', dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic"],
      {
        env: {
          ...DATED_ENV,
          GIT_AUTHOR_DATE: `${EPOCH + 8} +0000`,
          GIT_COMMITTER_DATE: `${EPOCH + 8} +0000`,
        },
      },
    );
    if (sideEdit !== undefined) {
      writeFileSync(path.join(dir, 'f'), '1\nR\n3\n');
      datedAt(dir, EPOCH + 8, 'add', 'f');
      datedAt(dir, EPOCH + 8, 'commit', '-q', '--no-edit');
    }
    datedAt(dir, EPOCH + 8, 'checkout', '-q', 'main');
    commitFileAt(dir, EPOCH + 9, 'u', 'u\n');
    datedAt(dir, EPOCH + 9, 'checkout', '-q', 'topic');
  };

/**
 * main: O, A. An orphan side root R2; side merges main keeping its own tree, topic
 * merges R2 keeping A's (tm), and up is tm plus u. The topic edits f, then merges
 * side by hand: its two merge bases, A and R2, have no ancestor of their own.
 */
const baselessCrissCross: Shape = (dir) => {
  commitFileAt(dir, EPOCH + 1, 'f', '1\nO\n3\n');
  commitFileAt(dir, EPOCH + 2, 'f', '1\nA\n3\n');
  datedAt(dir, EPOCH + 3, 'checkout', '-q', '--orphan', 'side');
  datedAt(dir, EPOCH + 3, 'rm', '-rfq', '.');
  commitFileAt(dir, EPOCH + 3, 'f', '1\nR2\n3\n');
  datedAt(dir, EPOCH + 4, 'merge', '-q', '-s', 'ours', '--allow-unrelated-histories', 'main');
  datedAt(dir, EPOCH + 4, 'checkout', '-q', '-b', 'topic', 'main');
  datedAt(dir, EPOCH + 5, 'merge', '-q', '-s', 'ours', '--allow-unrelated-histories', 'side~1');
  datedAt(dir, EPOCH + 5, 'branch', 'tm');
  datedAt(dir, EPOCH + 5, 'checkout', '-q', '-b', 'up', 'tm');
  commitFileAt(dir, EPOCH + 6, 'u', 'u\n');
  datedAt(dir, EPOCH + 6, 'checkout', '-q', 'topic');
  commitFileAt(dir, EPOCH + 7, 'f', '1\nY\n3\n');
  tryRunGitWithExit(
    ['-C', dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic"],
    {
      env: {
        ...DATED_ENV,
        GIT_AUTHOR_DATE: `${EPOCH + 8} +0000`,
        GIT_COMMITTER_DATE: `${EPOCH + 8} +0000`,
      },
    },
  );
  writeFileSync(path.join(dir, 'f'), '1\nY\n3\n');
  datedAt(dir, EPOCH + 8, 'add', 'f');
  datedAt(dir, EPOCH + 8, 'commit', '-q', '--no-edit');
  dated(dir, 'config', 'merge.conflictStyle', 'diff3');
};

/**
 * A criss-cross whose two merge bases edit `f` so that the virtual base depends on
 * the diff algorithm: the cross merges keep their own tree (`-s ours`), the topic
 * edits `f`, then merges the side by hand, again keeping its own tree.
 */
const algorithmCrissCross: Shape = (dir) => {
  commitFileAt(dir, EPOCH + 1, 'f', 'b\na\nc\na\nb\n');
  datedAt(dir, EPOCH + 1, 'checkout', '-q', '-b', 'side');
  commitFileAt(dir, EPOCH + 3, 'f', 'a\na\na\nb\nc\n');
  datedAt(dir, EPOCH + 1, 'checkout', '-q', '-b', 'topic', 'main');
  commitFileAt(dir, EPOCH + 2, 'f', 'b\na\na\nc\na\nb\n');
  datedAt(dir, EPOCH + 4, 'merge', '-q', '--no-ff', '-s', 'ours', 'side', '-m', 'topic takes side');
  datedAt(dir, EPOCH + 4, 'branch', 'tm');
  datedAt(dir, EPOCH + 4, 'checkout', '-q', '-b', 'up', 'tm');
  commitFileAt(dir, EPOCH + 4, 'u', 'u\n');
  datedAt(dir, EPOCH + 4, 'checkout', '-q', 'side');
  datedAt(
    dir,
    EPOCH + 5,
    'merge',
    '-q',
    '--no-ff',
    '-s',
    'ours',
    'topic~1',
    '-m',
    'side takes topic',
  );
  datedAt(dir, EPOCH + 6, 'checkout', '-q', 'topic');
  commitFileAt(dir, EPOCH + 7, 'f', 'Y\n');
  datedAt(dir, EPOCH + 8, 'merge', '-q', '--no-ff', '-s', 'ours', 'side', '-m', 'merge side');
};

/** topic: t1, a commit that starts empty, t3; main advances with u1. */
const withEmptyCommit: Shape = (dir) => {
  commitFile(dir, 'base');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 't1');
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'empty');
  commitFile(dir, 't3');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'u1');
  dated(dir, 'checkout', '-q', 'topic');
};

const setUp = (label: string, shape: Shape) => {
  const dirs = {
    ours: path.join(root, `${label}-ours`),
    theirs: path.join(root, `${label}-theirs`),
  };
  for (const dir of [dirs.ours, dirs.theirs]) {
    runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
    dated(dir, 'config', 'user.name', 't');
    dated(dir, 'config', 'user.email', 't@t');
    shape(dir);
  }
  return dirs;
};

const readGit = (dir: string, name: string): string | undefined => {
  const file = path.join(dir, '.git', name);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

/** The hook lines a sequencer commit of `message` fires. */
const commitPair = (message: string): ReadonlyArray<string> => [
  'prepare-commit-msg COMMIT_EDITMSG message',
  message,
  'post-commit',
];

const EDITOR_TEMPLATE =
  /\n# (?:Conflicts:|It looks like you may be committing a merge|Please enter the commit message)/;

/** git appends its editor template (conflict list, merge notice, help) to COMMIT_EDITMSG; tsgit writes none, so only the message is compared. */
const editMessage = (dir: string): string | undefined =>
  readGit(dir, 'COMMIT_EDITMSG')?.split(EDITOR_TEMPLATE)[0];

const state = (dir: string) => ({
  log: git(dir, 'log', '--format=%H %P %an %s', 'HEAD'),
  headLog: git(dir, 'reflog', '--format=%H %gs', 'HEAD'),
  topicLog: git(dir, 'reflog', '-2', '--format=%H %gs', 'refs/heads/topic'),
  origHead: readGit(dir, 'ORIG_HEAD'),
  rewritten: git(dir, 'for-each-ref', 'refs/rewritten'),
  rewrittenDir: existsSync(path.join(dir, '.git', 'refs', 'rewritten')),
  merge: [
    'MERGE_HEAD',
    'MERGE_MSG',
    'MERGE_MODE',
    'REBASE_HEAD',
    'AUTO_MERGE',
    'CHERRY_PICK_HEAD',
  ].map((f) => readGit(dir, f)),
  index: git(dir, 'ls-files', '-s'),
  editMsg: editMessage(dir),
  stop: STOP_FILES.map((f) => readGit(dir, `rebase-merge/${f}`)),
});

const tsgitAt = (dir: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return createNodeContext({ workDir: dir });
};

const rebaseBoth = async (
  dirs: { ours: string; theirs: string },
  gitArgs: ReadonlyArray<string>,
  input: RebaseRunInput,
): Promise<Awaited<ReturnType<typeof rebaseRun>>> => {
  tryRunGitWithExit(['-C', dirs.theirs, 'rebase', ...gitArgs, 'main'], { env: DATED_ENV });
  return rebaseRun(tsgitAt(dirs.ours), input);
};

/** main: base, m1 sets f; topic off base: t1 adds a, t2 adds b, t3 sets f, t4 adds c. */
const flatTopic: Shape = (dir) => {
  commitFile(dir, 'base');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  for (const file of ['a', 'b']) commitFile(dir, file);
  commitFile(dir, 'f', 'TOPIC\n');
  commitFile(dir, 'c');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'f', 'MAIN\n');
  dated(dir, 'checkout', '-q', 'topic');
  installPostRewriteLog(dir);
};

/** base; s1 off base sets f; topic off base: p, no-ff merge of s1, q; main gains m1 setting f. */
const twoParentMerge: Shape = (dir) => {
  commitFile(dir, 'base');
  dated(dir, 'checkout', '-q', '-b', 's1');
  commitFile(dir, 'f', 'S1\n');
  dated(dir, 'checkout', '-q', 'main');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 'p');
  dated(dir, 'merge', '-q', '--no-ff', 's1', '-m', "Merge branch 's1' into topic");
  commitFile(dir, 'q');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'f', 'MAIN\n');
  dated(dir, 'checkout', '-q', 'topic');
  installPostRewriteLog(dir);
};

const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const OCTOPUS_MESSAGE = "Merge branches 's1' and 's2' into topic";

/** base; s1 and s2 off base each set one file; topic off base: p, the octopus of s1 and s2, q. */
const octopusSides = (dir: string, files: { s1: [string, string]; s2: [string, string] }): void => {
  commitFile(dir, 'base');
  commitFile(dir, 'f', 'base\n');
  dated(dir, 'checkout', '-q', '-b', 's1');
  commitFile(dir, files.s1[0], files.s1[1]);
  dated(dir, 'checkout', '-q', 'main');
  dated(dir, 'checkout', '-q', '-b', 's2');
  commitFile(dir, files.s2[0], files.s2[1]);
  dated(dir, 'checkout', '-q', 'main');
  dated(dir, 'checkout', '-q', '-b', 'topic');
};

const advanceMain = (dir: string): void => {
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'm');
  dated(dir, 'checkout', '-q', 'topic');
};

/** base; s1, s2 off base add one file each; topic: p, octopus of s1 and s2, q; main gains m. */
const octopus: Shape = (dir) => {
  octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
  commitFile(dir, 'p');
  dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
  commitFile(dir, 'q');
  advanceMain(dir);
};

/** The octopus with main unchanged: every instruction fast-forwards. */
const octopusFastForward: Shape = (dir) => {
  octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
  commitFile(dir, 'p');
  dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
  commitFile(dir, 'q');
};

/** s2 and p both set f; the octopus conflicts on its last head and is resolved by hand. */
const octopusLastHeadConflict: Shape = (dir) => {
  octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['f', 'S2\n'] });
  commitFile(dir, 'f', 'P\n');
  tryRunGitWithExit(['-C', dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE], {
    env: DATED_ENV,
  });
  writeFileSync(path.join(dir, 'f'), 'R\n');
  dated(dir, 'add', 'f');
  dated(dir, 'commit', '-q', '--no-edit');
  commitFile(dir, 'q');
  advanceMain(dir);
};

/** s2 and p both add aa differently; the octopus stops on aa and is resolved by hand. */
const octopusLastHeadAddAdd: Shape = (dir) => {
  octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['aa', 'x\ntheirs\n'] });
  commitFile(dir, 'aa', 'x\nours\n');
  tryRunGitWithExit(['-C', dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE], {
    env: DATED_ENV,
  });
  writeFileSync(path.join(dir, 'aa'), 'R\n');
  dated(dir, 'add', 'aa');
  dated(dir, 'commit', '-q', '--no-edit');
  commitFile(dir, 'q');
  advanceMain(dir);
};

/** s1 and p both set f; the three-parent original is built with commit-tree. */
const octopusPreLastConflict: Shape = (dir) => {
  octopusSides(dir, { s1: ['f', 'S1\n'], s2: ['s2', 's2\n'] });
  commitFile(dir, 'f', 'P\n');
  dated(dir, 'checkout', 's1', '--', 'f');
  dated(dir, 'checkout', 's2', '--', 's2');
  dated(dir, 'commit', '-q', '-m', 'scratch');
  const tree = dated(dir, 'rev-parse', 'HEAD^{tree}').trim();
  dated(dir, 'reset', '-q', '--hard', 'HEAD~1');
  const merged = dated(
    dir,
    'commit-tree',
    tree,
    '-p',
    'HEAD',
    '-p',
    's1',
    '-p',
    's2',
    '-m',
    'octo',
  );
  dated(dir, 'reset', '-q', '--hard', merged.trim());
  commitFile(dir, 'q');
  advanceMain(dir);
};

/** base carries p; the side commit deletes p and conflicts on k with main's u1; topic merges side. */
const sideDeletingP: Shape = (dir) => {
  writeFileSync(path.join(dir, 'p'), 'p\n');
  commitFile(dir, 'k', 'base\n');
  dated(dir, 'add', 'p');
  dated(dir, 'commit', '-q', '-m', 'p');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 'c1');
  dated(dir, 'checkout', '-q', '-b', 'side', 'main');
  dated(dir, 'rm', '-q', 'p');
  writeFileSync(path.join(dir, 'k'), 'side\n');
  dated(dir, 'add', 'k');
  dated(dir, 'commit', '-q', '-m', 's1');
  dated(dir, 'checkout', '-q', 'topic');
  dated(dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic");
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'k', 'main\n');
  dated(dir, 'checkout', '-q', 'topic');
};

/** The side commit `t` conflicts on keep with main and is followed by a `reset onto` once labelled. */
const sideConflictingOnKeep =
  (entries: ReturnType<typeof entriesOf>): Shape =>
  (dir) => {
    buildStoppedMerge(dir, entries);
    dated(dir, 'checkout', '-q', '-b', 'topic', 't~1');
    commitFile(dir, 'c1');
    dated(dir, 'merge', '-q', '--no-ff', 't', '-m', "Merge branch 't' into topic");
  };

// git checks an ignored occupant out of the way, so the reset step does not stop on these shapes.
const GIT_DISPLACES_IGNORED_ADDS: ReadonlySet<string> = new Set(['I1', 'I2', 'I4']);

const RESET_ROWS = ABORT_ROWS.flatMap((row) => row.variants.map((variant) => ({ row, variant })));

const resetStepState = (dir: string) => ({
  head: git(dir, 'rev-parse', 'HEAD'),
  listing: listing(dir),
  index: indexState(dir),
  todo: readGit(dir, 'rebase-merge/git-rebase-todo'),
  done: readGit(dir, 'rebase-merge/done'),
  rebaseHead: readGit(dir, 'REBASE_HEAD'),
});

/** Git's precondition refusal names no path while tsgit lists the tracked change, so only untracked paths are comparable. */
const comparable = (outcome: Outcome): Outcome =>
  outcome.untracked.length === 0 ? { ...outcome, localChanges: [] } : outcome;

const tsgitRefusal = (err: unknown): Outcome => outcomeOfTsgitRefusal(err, 'WORKING_TREE_DIRTY');

const refusedResetState = (dir: string) => ({
  head: git(dir, 'rev-parse', 'HEAD'),
  occupant: readFileSync(path.join(dir, 'p'), 'utf8'),
  index: git(dir, 'ls-files', '--stage'),
  todo: readGit(dir, 'rebase-merge/git-rebase-todo'),
  done: readGit(dir, 'rebase-merge/done'),
  end: readGit(dir, 'rebase-merge/end'),
  msgnum: readGit(dir, 'rebase-merge/msgnum'),
  rebaseHead: readGit(dir, 'REBASE_HEAD'),
  rewritten: readGit(dir, 'rebase-merge/rewritten-list'),
});

/** Each post-rewrite group's targets, renumbered by order of first appearance. */
const targetsByGroup = (dir: string): ReadonlyArray<ReadonlyArray<string>> => {
  const seen: string[] = [];
  return rewriteGroups(dir).map((group) =>
    group.slice(1).map((line) => {
      const target = line.split(' -> ')[1] as string;
      if (!seen.includes(target)) seen.push(target);
      return `<${seen.indexOf(target)}>`;
    }),
  );
};

describe.skipIf(!GIT_AVAILABLE)('rebase --rebase-merges interop', () => {
  describe('Given a topic that merged a side branch, and an advanced main', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then the commits, the merge, the reflogs and the cleaned labels agree', async () => {
        // Arrange
        const dirs = setUp('clean', forked());
        const sut = rebaseBoth;

        // Act
        await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given main already carries the merged side commit', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then both drop the merge that has nothing left to merge', async () => {
        // Arrange
        const dirs = setUp('kept-merge', forked({ upstreamFile: 'y' }));
        const sut = rebaseBoth;

        // Act
        await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given a topic with merges already on main', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then every instruction fast-forwards alike', async () => {
        // Arrange
        const dirs = setUp('kept', forked({ advanceMain: false }));
        const sut = rebaseBoth;

        // Act
        await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given a merged side branch rooted outside the range', () => {
    describe.each([
      { mode: 'no-rebase-cousins', args: ['-r'], rebaseMerges: true },
      {
        mode: 'rebase-cousins',
        args: ['--rebase-merges=rebase-cousins'],
        rebaseMerges: 'rebase-cousins' as const,
      },
    ])('When both tools rebase it with $mode', ({ mode, args, rebaseMerges }) => {
      it('Then the cousin lands where git puts it', async () => {
        // Arrange
        const dirs = setUp(`cousin-${mode}`, cousin);
        const sut = rebaseBoth;

        // Act
        await sut(dirs, args, { upstream: 'main', rebaseMerges });

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given a topic commit that starts empty', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then both keep it as an empty commit', async () => {
        // Arrange
        const dirs = setUp('empty', withEmptyCommit);
        const sut = rebaseBoth;

        // Act
        await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given a merge whose recreation conflicts', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then both stop on the merge with the same state', async () => {
        // Arrange
        const dirs = setUp('stop', forked({ conflict: true }));
        const sut = rebaseBoth;

        // Act
        await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });

    describe('When both tools resolve and continue under logging commit hooks', () => {
      /** The whole log; git's editor template (comment lines, sizes, blanks) is the only difference and tsgit writes none. */
      const mergeCommitHooks = (dir: string): ReadonlyArray<string> =>
        readHookLog(dir)
          .split('\n')
          .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line));

      it('Then prepare-commit-msg and post-commit fire as in git, with no pre-commit or commit-msg', async () => {
        // Arrange
        const dirs = setUp('stop-continue-hooks', forked({ conflict: true }));
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        for (const dir of [dirs.ours, dirs.theirs]) {
          installHookLog(dir, ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']);
          truncateHookLog(dir);
          writeFileSync(path.join(dir, 'y'), 'st\n');
          dated(dir, 'add', 'y');
        }
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(mergeCommitHooks(dirs.ours)).toEqual(mergeCommitHooks(dirs.theirs));
        expect(mergeCommitHooks(dirs.ours)).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG message',
          "Merge branch 'side' into topic",
          'post-commit',
          'prepare-commit-msg COMMIT_EDITMSG message',
          'c3',
          'post-commit',
        ]);
      });
    });

    describe.each([
      {
        action: 'continue',
        gitArgs: ['--continue'],
        run: (dir: string) => rebaseContinue(tsgitAt(dir)),
      },
      { action: 'skip', gitArgs: ['--skip'], run: (dir: string) => rebaseSkip(tsgitAt(dir)) },
      { action: 'abort', gitArgs: ['--abort'], run: (dir: string) => rebaseAbort(tsgitAt(dir)) },
    ])('When both tools resolve and $action', ({ action, gitArgs, run }) => {
      it('Then the finished history agrees', async () => {
        // Arrange
        const dirs = setUp(`stop-${action}`, forked({ conflict: true }));
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        for (const dir of [dirs.ours, dirs.theirs]) {
          writeFileSync(path.join(dir, 'y'), 'st\n');
          dated(dir, 'add', 'y');
        }
        const sut = run;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', ...gitArgs], { env: DATED_ENV });
        await sut(dirs.ours);

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe.each([
    { row: 'A15', label: 'flat-topic', shape: flatTopic, created: [['<0>', '<1>', '<1>', '<2>']] },
    {
      row: 'A16',
      label: 'two-parent',
      shape: twoParentMerge,
      created: [['<0>', '<1>', '<1>', '<2>']],
    },
  ])(
    'Given $row, a --rebase-merges rebase whose conflicting pick is skipped',
    ({ label, shape, created }) => {
      describe('When both tools skip the stop', () => {
        it('Then the state and the post-rewrite mapping agree', async () => {
          // Arrange
          const dirs = setUp(`skip-${label}`, shape);
          await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
          const sut = rebaseSkip;

          // Act
          tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--skip'], { env: DATED_ENV });
          await sut(tsgitAt(dirs.ours));

          // Assert
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
          expect(rewriteGroups(dirs.ours)).toEqual(rewriteGroups(dirs.theirs));
          expect(targetsByGroup(dirs.ours)).toEqual(created);
        });
      });
    },
  );

  describe('Given a resolved conflict followed by a reset step that would restore an untracked file', () => {
    describe('When both tools continue', () => {
      it('Then both refuse, keep the file and HEAD, and reschedule the reset step', async () => {
        // Arrange
        const dirs = setUp('reset-occupant', sideDeletingP);
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        for (const dir of [dirs.ours, dirs.theirs]) {
          writeFileSync(path.join(dir, 'k'), 'resolved\n');
          dated(dir, 'add', 'k');
          writeFileSync(path.join(dir, 'p'), 'occupant\n');
        }
        const sut = rebaseContinue;

        // Act
        const gitExit = tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], {
          env: DATED_ENV,
        }).exitCode;
        const failure = await sut(tsgitAt(dirs.ours)).catch((err: unknown) => err);

        // Assert
        expect(gitExit).toBe(1);
        expect(failure).toMatchObject({ data: { code: 'WORKING_TREE_DIRTY', untracked: ['p'] } });
        expect(refusedResetState(dirs.ours)).toEqual(refusedResetState(dirs.theirs));
        expect(readGit(dirs.theirs, 'rebase-merge/git-rebase-todo')).toMatch(/^reset onto\n/);
      });
    });
  });

  describe.each(RESET_ROWS)(
    'Given $row.shape/$variant at a reset step over an occupant',
    ({
      row,
      variant,
    }: {
      row: AbortRow;
      variant: (typeof ABORT_ROWS)[number]['variants'][number];
    }) => {
      describe('When both tools continue the rebase', () => {
        it('Then the refusal, work tree, index and stop state match', async () => {
          // Arrange
          const dirs = setUp(
            `reset-${row.shape}-${variant}`,
            sideConflictingOnKeep(entriesOf(variant, row)),
          );
          await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
          const occupant =
            variant === 'reset-adds' ? (row.addOccupant ?? row.occupant) : row.occupant;
          for (const dir of [dirs.ours, dirs.theirs]) {
            writeFileSync(path.join(dir, 'keep'), 'a\n');
            dated(dir, 'add', 'keep');
            occupant(dir);
          }
          const sut = rebaseContinue;

          // Act
          const gitRun = tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], {
            env: DATED_ENV,
          });
          const gitExit = gitRun.exitCode;
          const expected = gitExit === 0 ? OK : comparable(outcomeOfGitStderr(gitRun.stderr));
          const result = await sut(tsgitAt(dirs.ours)).then(() => OK, tsgitRefusal);

          // Assert
          expect(expected).toEqual(REBASE_MERGES_RESET_PINS[`${row.shape}/${variant}`] ?? expected);
          expect(comparable(result)).toEqual(expected);
          expect(listing(dirs.ours)).toEqual(listing(dirs.theirs));
          expect(indexState(dirs.ours)).toEqual(indexState(dirs.theirs));
          if (variant === 'reset-adds' && !GIT_DISPLACES_IGNORED_ADDS.has(row.shape)) {
            expect(gitExit).toBe(1);
            expect(readGit(dirs.theirs, 'rebase-merge/git-rebase-todo')).toMatch(/^reset /);
          }
          if (gitExit !== 0) {
            expect(resetStepState(dirs.ours)).toEqual(resetStepState(dirs.theirs));
          }
        });
      });
    },
  );

  describe.each([
    { label: 'clean', shape: octopus },
    { label: 'fast-forward', shape: octopusFastForward },
  ])('Given an octopus merge that recreates $label', ({ label, shape }) => {
    describe('When both tools rebase it with merges', () => {
      it('Then the three-parent merge, the reflogs and ORIG_HEAD agree', async () => {
        // Arrange
        const dirs = setUp(`octopus-${label}`, shape);
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).not.toBe('conflict');
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe.each(['m-older', 'd-older'] as const)(
    'Given a merge whose branch and HEAD have two merge bases, %s',
    (order) => {
      describe('When both tools rebase it with merges', () => {
        it('Then both merge over the virtual base and agree', async () => {
          // Arrange
          const dirs = setUp(`criss-clean-${order}`, crissCross(undefined, order));
          const sut = rebaseBoth;

          // Act
          const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

          // Assert
          expect(result.kind).toBe('rebased');
          expect(readFileSync(path.join(dirs.theirs, 'f'), 'utf8')).toBe('1\nY\n3\n');
          expect(readFileSync(path.join(dirs.ours, 'f'), 'utf8')).toBe('1\nY\n3\n');
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        });
      });
    },
  );

  describe('Given a merge whose recreation conflicts, under diff3 with core.abbrev=12', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then both stop with a 12-character base label and the same state', async () => {
        // Arrange
        const dirs = setUp('stop-abbrev', (dir) => {
          dated(dir, 'config', 'core.abbrev', '12');
          dated(dir, 'config', 'merge.conflictStyle', 'diff3');
          dated(dir, 'config', 'commit.gpgsign', 'false');
          forked({ conflict: true })(dir);
        });
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('conflict');
        const theirs = readFileSync(path.join(dirs.theirs, 'y'), 'utf8');
        expect(theirs).toMatch(/^\|{7} [0-9a-f]{12}$/m);
        expect(readFileSync(path.join(dirs.ours, 'y'), 'utf8')).toBe(theirs);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given a merge whose branch and HEAD have two merge bases', () => {
    describe('When both tools rebase it with merges and the merge conflicts under diff3', () => {
      it('Then both stop with the merged common ancestors label in the file', async () => {
        // Arrange
        const dirs = setUp('criss-conflict', (dir) => {
          crissCross('1\nZ\n3\n')(dir);
          dated(dir, 'config', 'merge.conflictStyle', 'diff3');
        });
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(readFileSync(path.join(dirs.theirs, 'f'), 'utf8')).toContain(
          '||||||| merged common ancestors',
        );
        expect(readFileSync(path.join(dirs.ours, 'f'), 'utf8')).toBe(
          readFileSync(path.join(dirs.theirs, 'f'), 'utf8'),
        );
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe.each([
    [
      'myers',
      'a\na\n<<<<<<<<< Temporary merge branch 1\nc\n=========\n>>>>>>>>> Temporary merge branch 2\na\nb\nc\n',
    ],
    [
      'histogram',
      'a\na\n<<<<<<<<< Temporary merge branch 1\n=========\na\nb\n>>>>>>>>> Temporary merge branch 2\nc\n',
    ],
  ] as const)(
    'Given a merge whose two merge bases make the virtual base depend on diff.algorithm=%s',
    (algorithm, virtualBase) => {
      describe('When both tools rebase it with merges and the merge conflicts', () => {
        it('Then both stop with the same state over the same virtual base', async () => {
          // Arrange
          const dirs = setUp(`criss-${algorithm}`, (dir) => {
            algorithmCrissCross(dir);
            dated(dir, 'config', 'diff.algorithm', algorithm);
          });
          tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '-r', '--onto', 'up', 'tm'], {
            env: DATED_ENV,
          });
          const sut = rebaseRun;

          // Act
          const result = await sut(tsgitAt(dirs.ours), {
            upstream: 'tm',
            onto: 'up',
            rebaseMerges: true,
          });

          // Assert
          expect(result.kind).toBe('conflict');
          expect(git(dirs.theirs, 'cat-file', 'blob', ':1:f')).toBe(virtualBase);
          expect(git(dirs.ours, 'cat-file', 'blob', ':1:f')).toBe(virtualBase);
          expect(readFileSync(path.join(dirs.ours, 'f'), 'utf8')).toBe(
            readFileSync(path.join(dirs.theirs, 'f'), 'utf8'),
          );
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        });
      });
    },
  );

  describe('Given a recreated merge whose two merge bases share no ancestor', () => {
    describe('When both tools rebase it onto another base under diff3', () => {
      it('Then both stop with the empty tree block inside the merged common ancestors', async () => {
        // Arrange
        const dirs = setUp('criss-baseless', baselessCrissCross);
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '-r', '--onto', 'up', 'tm'], {
          env: DATED_ENV,
        });
        const sut = rebaseRun;

        // Act
        const result = await sut(tsgitAt(dirs.ours), {
          upstream: 'tm',
          onto: 'up',
          rebaseMerges: true,
        });

        // Assert
        const work = readFileSync(path.join(dirs.theirs, 'f'), 'utf8');
        expect(result.kind).toBe('conflict');
        expect(work).toContain('||||||| merged common ancestors');
        expect(work).toContain('||||||||| empty tree');
        expect(work).toContain('>>>>>>> refs/rewritten/side');
        expect(readFileSync(path.join(dirs.ours, 'f'), 'utf8')).toBe(work);
        expect(git(dirs.ours, 'cat-file', 'blob', ':1:f')).toBe(
          git(dirs.theirs, 'cat-file', 'blob', ':1:f'),
        );
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given an octopus merge whose last head conflicts when recreated', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then both stop with the same merge heads, message, index and todo state', async () => {
        // Arrange
        const dirs = setUp('octopus-last', octopusLastHeadConflict);
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        if (result.kind !== 'conflict') throw new Error(`expected conflict, got ${result.kind}`);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-files', '--stage')).toEqual(
          git(dirs.theirs, 'ls-files', '--stage'),
        );
        expect(readGit(dirs.ours, 'MERGE_HEAD')).toBe(readGit(dirs.theirs, 'MERGE_HEAD'));
        expect(readGit(dirs.ours, 'MERGE_MODE')).toBe('no-ff');
        expect(readGit(dirs.ours, 'AUTO_MERGE')).toBeUndefined();
      });
    });
  });

  describe('Given commit.cleanup scissors and an octopus merge whose last head conflicts', () => {
    const scissors: Shape = (dir) => {
      octopusLastHeadConflict(dir);
      git(dir, 'config', 'commit.cleanup', 'scissors');
    };

    describe('When both tools rebase it with merges', () => {
      it('Then both open the conflict block with the cut line', async () => {
        // Arrange
        const dirs = setUp('octopus-scissors', scissors);
        const sut = rebaseBoth;

        // Act
        await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(readGit(dirs.theirs, 'MERGE_MSG')).toContain('>8');
        expect(readGit(dirs.ours, 'MERGE_MSG')).toBe(readGit(dirs.theirs, 'MERGE_MSG'));
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given an octopus merge whose last head conflicts on f when recreated', () => {
    describe('When both tools rebase it with merges', () => {
      it("Then f carries git's temporary-file labels and every file matches", async () => {
        // Arrange
        const dirs = setUp('octopus-labels', octopusLastHeadConflict);
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        if (result.kind !== 'conflict') throw new Error(`expected conflict, got ${result.kind}`);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-files', '-s', '-v')).toEqual(
          git(dirs.theirs, 'ls-files', '-s', '-v'),
        );
        const ours = withMergeFileLabelsNamed(twinState(dirs.ours).files);
        const theirs = withMergeFileLabelsNamed(twinState(dirs.theirs).files);
        expect(ours.files).toEqual(theirs.files);
        for (const labelled of [ours.labels.f, theirs.labels.f]) {
          expect(labelled).toHaveLength(2);
          expect(new Set(labelled).size).toBe(2);
        }
      });
    });
  });

  describe('Given an octopus merge whose last head adds aa as the recreated p does', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then aa keeps our side with no markers, as git leaves it', async () => {
        // Arrange
        const dirs = setUp('octopus-add-add', octopusLastHeadAddAdd);
        for (const dir of [dirs.ours, dirs.theirs]) {
          expect(tryRunGitWithExit(['-C', dir, 'cat-file', '-e', EMPTY_BLOB]).exitCode).not.toBe(0);
        }
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        if (result.kind !== 'conflict') throw new Error(`expected conflict, got ${result.kind}`);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-files', '-s', '-v')).toEqual(
          git(dirs.theirs, 'ls-files', '-s', '-v'),
        );
        const ours = withMergeFileLabelsNamed(twinState(dirs.ours).files);
        const theirs = withMergeFileLabelsNamed(twinState(dirs.theirs).files);
        expect(ours.files).toEqual(theirs.files);
        expect(ours.files.aa).toBe('plain x\nours\n');
        expect(ours.labels.aa).toBeUndefined();
        expect(theirs.labels.aa).toBeUndefined();
      });
    });
  });

  describe('Given an octopus merge whose first head conflicts with HEAD when recreated', () => {
    describe('When both tools rebase it with merges', () => {
      it('Then both stop with a clean tree and index, the message alone and no merge heads', async () => {
        // Arrange
        const dirs = setUp('octopus-mid', octopusPreLastConflict);
        const sut = rebaseBoth;

        // Act
        const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

        // Assert
        if (result.kind !== 'conflict') throw new Error(`expected conflict, got ${result.kind}`);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-files', '--stage')).toEqual(
          git(dirs.theirs, 'ls-files', '--stage'),
        );
        expect(git(dirs.ours, 'status', '--porcelain')).toEqual(
          git(dirs.theirs, 'status', '--porcelain'),
        );
        expect(readGit(dirs.ours, 'MERGE_HEAD')).toBeUndefined();
        expect(readGit(dirs.ours, 'MERGE_MSG')).toBe('octo\n');
      });
    });
  });
  describe('Given an octopus stopped on its last head', () => {
    const resolve = (dir: string): void => {
      writeFileSync(path.join(dir, 'f'), 'R\n');
      dated(dir, 'add', 'f');
    };
    const gitContinues = (dir: string, flag: string): void => {
      tryRunGitWithExit(['-C', dir, 'rebase', flag], { env: DATED_ENV });
    };

    describe('When both tools resolve and continue', () => {
      it('Then the three-parent merge, the reflogs and the state agree', async () => {
        // Arrange
        const dirs = setUp('octopus-continue', octopusLastHeadConflict);
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        resolve(dirs.ours);
        resolve(dirs.theirs);
        const sut = rebaseContinue;

        // Act
        gitContinues(dirs.theirs, '--continue');
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(
          git(dirs.ours, 'rev-list', '--parents', '-1', 'HEAD~1').trim().split(' '),
        ).toHaveLength(4);
      });
    });

    describe('When both tools skip', () => {
      it('Then the merge is dropped and the pick after it lands on the rebased parent', async () => {
        // Arrange
        const dirs = setUp('octopus-skip', octopusLastHeadConflict);
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        const sut = rebaseSkip;

        // Act
        gitContinues(dirs.theirs, '--skip');
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });

    describe('When git stopped and tsgit continues', () => {
      it('Then the result equals git continuing its own stop', async () => {
        // Arrange
        const dirs = setUp('octopus-cross-git-stops', octopusLastHeadConflict);
        for (const dir of [dirs.ours, dirs.theirs]) {
          tryRunGitWithExit(['-C', dir, 'rebase', '-r', 'main'], { env: DATED_ENV });
          resolve(dir);
        }
        const sut = rebaseContinue;

        // Act
        gitContinues(dirs.theirs, '--continue');
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });

    describe('When tsgit stopped and git continues', () => {
      it('Then the result equals tsgit continuing its own stop', async () => {
        // Arrange
        const dirs = setUp('octopus-cross-tsgit-stops', octopusLastHeadConflict);
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '-r', 'main'], { env: DATED_ENV });
        resolve(dirs.theirs);
        const sut = rebaseRun;

        // Act
        await sut(tsgitAt(dirs.ours), { upstream: 'main', rebaseMerges: true });
        resolve(dirs.ours);
        gitContinues(dirs.ours, '--continue');
        gitContinues(dirs.theirs, '--continue');

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given an octopus whose first head failed to merge', () => {
    describe('When both tools continue with nothing staged', () => {
      it('Then the merge is dropped and the state agrees', async () => {
        // Arrange
        const dirs = setUp('octopus-mid-continue', octopusPreLastConflict);
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe('Given an octopus stopped on its last head under logging commit hooks', () => {
    const hookLines = (dir: string): ReadonlyArray<string> =>
      readHookLog(dir)
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line));

    describe('When both tools resolve and continue', () => {
      it('Then prepare-commit-msg and post-commit fire as in git, the picks before the stop included', async () => {
        // Arrange
        const dirs = setUp('octopus-hooks', octopusLastHeadConflict);
        for (const dir of [dirs.ours, dirs.theirs]) {
          installHookLog(dir, ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']);
          truncateHookLog(dir);
        }
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        const atStop = [hookLines(dirs.ours), hookLines(dirs.theirs)];
        for (const dir of [dirs.ours, dirs.theirs]) {
          truncateHookLog(dir);
          writeFileSync(path.join(dir, 'f'), 'R\n');
          dated(dir, 'add', 'f');
        }
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(atStop[0]).toEqual(atStop[1]);
        expect(atStop[0]).toEqual([...commitPair('s1'), ...commitPair('f'), ...commitPair('f')]);
        expect(hookLines(dirs.ours)).toEqual(hookLines(dirs.theirs));
        expect(hookLines(dirs.ours)).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG message',
          OCTOPUS_MESSAGE,
          'post-commit',
          ...commitPair('q'),
        ]);
      });
    });
  });
  describe('Given an octopus stopped on its last head and resolved under a rewriting prepare-commit-msg', () => {
    describe('When both tools continue', () => {
      it('Then the rewritten message lands in the merge commit and the reflog', async () => {
        // Arrange
        const dirs = setUp('octopus-hook-rewrite', octopusLastHeadConflict);
        await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
        for (const dir of [dirs.ours, dirs.theirs]) {
          installHookLog(dir, ['prepare-commit-msg']);
          setHookFlag(dir, 'rewrite', 'prepare-commit-msg');
          writeFileSync(path.join(dir, 'f'), 'R\n');
          dated(dir, 'add', 'f');
        }
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.ours));

        // Assert
        const mergeMessage = (dir: string) => git(dir, 'log', '-1', '--format=%B', 'HEAD~1');
        expect(mergeMessage(dirs.ours)).toBe(mergeMessage(dirs.theirs));
        expect(mergeMessage(dirs.ours)).toContain('rewritten by prepare-commit-msg');
        const continueEntry = (dir: string) =>
          git(dir, 'reflog', '--format=%gs', 'HEAD')
            .split('\n')
            .filter((line) => line.startsWith('rebase (continue)'));
        expect(continueEntry(dirs.ours)).toEqual(continueEntry(dirs.theirs));
        expect(continueEntry(dirs.ours)).toEqual([
          'rebase (continue): rewritten by prepare-commit-msg',
        ]);
      });
    });
  });

  describe('Given an octopus stopped on its last head and resolved under a refusing prepare-commit-msg', () => {
    const refuseThenHeal = async (
      label: string,
    ): Promise<{
      dirs: { ours: string; theirs: string };
      error: unknown;
      gitExit: number;
    }> => {
      const dirs = setUp(label, octopusLastHeadConflict);
      await rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });
      for (const dir of [dirs.ours, dirs.theirs]) {
        installHookLog(dir, ['prepare-commit-msg']);
        setHookFlag(dir, 'fail', 'prepare-commit-msg');
        writeFileSync(path.join(dir, 'f'), 'R\n');
        dated(dir, 'add', 'f');
      }
      const gitExit = tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], {
        env: DATED_ENV,
      }).exitCode;
      let error: unknown;
      try {
        await rebaseContinue(tsgitAt(dirs.ours));
      } catch (err) {
        error = err;
      }
      return { dirs, error, gitExit };
    };

    describe('When both tools continue', () => {
      it('Then git exits 1, tsgit throws HOOK_FAILED, and HEAD, the index and MERGE_HEAD stay', async () => {
        // Arrange
        const sut = refuseThenHeal;

        // Act
        const { dirs, error, gitExit } = await sut('octopus-hook-refuse');

        // Assert
        expect(gitExit).toBe(1);
        expect((error as TsgitError).data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(git(dirs.ours, 'rev-parse', 'HEAD')).toBe(git(dirs.theirs, 'rev-parse', 'HEAD'));
        expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
        expect(readGit(dirs.ours, 'MERGE_HEAD')).toBe(readGit(dirs.theirs, 'MERGE_HEAD'));
      });

      it('Then continuing again with the hook healed completes the three-parent merge on both', async () => {
        // Arrange
        const { dirs } = await refuseThenHeal('octopus-hook-heal');
        for (const dir of [dirs.ours, dirs.theirs]) clearHookFlags(dir);
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(
          git(dirs.ours, 'rev-list', '--parents', '-1', 'HEAD~1').trim().split(' '),
        ).toHaveLength(4);
      });
    });
  });

  describe('Given an octopus recreated under logging merge hooks', () => {
    const MERGE_HOOKS = [
      'pre-commit',
      'pre-merge-commit',
      'prepare-commit-msg',
      'commit-msg',
      'post-commit',
      'post-merge',
    ];
    const sizedPair = (message: string): ReadonlyArray<string> => [
      'prepare-commit-msg COMMIT_EDITMSG message',
      String(message.length + 1),
      message,
      'post-commit',
    ];
    const octopusWindow = (dir: string): ReadonlyArray<string> =>
      readHookLog(dir)
        .split('\n')
        .filter((line) => line !== '');
    const hooked = (label: string, shape: Shape = octopus) => {
      const dirs = setUp(label, shape);
      for (const dir of [dirs.ours, dirs.theirs]) {
        installHookLog(dir, MERGE_HOOKS);
        installPostRewriteLog(dir);
      }
      return dirs;
    };
    const rebaseSettled = async (dirs: { ours: string; theirs: string }): Promise<unknown> => {
      tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '-r', 'main'], { env: DATED_ENV });
      try {
        await rebaseRun(tsgitAt(dirs.ours), { upstream: 'main', rebaseMerges: true });
      } catch (err) {
        return err;
      }
      return undefined;
    };

    /** The hook lines of the resume; git's editor template (comment lines, sizes, blanks) is the only difference and tsgit writes none. */
    const resumeHooks = (dir: string): ReadonlyArray<string> =>
      readHookLog(dir)
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line));

    describe('When both tools rebase it with merges and post-rewrite is logged', () => {
      it('Then post-rewrite maps the octopus to its recreation, as git does', async () => {
        // Arrange
        const dirs = hooked('octopus-post-rewrite');
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        expect(rewriteGroups(dirs.ours)).toEqual(rewriteGroups(dirs.theirs));
        for (const dir of [dirs.ours, dirs.theirs]) {
          const mapping = `${git(dir, 'rev-parse', 'topic@{1}~1').trim()} ${git(dir, 'rev-parse', 'HEAD~1').trim()}`;
          expect(
            readFileSync(path.join(dir, '.git', 'post-rewrite.out'), 'utf8').split('\n'),
          ).toContain(mapping);
        }
      });
    });

    describe('When every line fast-forwards with every merge hook wired', () => {
      it('Then neither tool fires a merge hook', async () => {
        // Arrange
        const dirs = hooked('octopus-fast-forward-hooks', octopusFastForward);
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
        expect(readHookLog(dirs.ours)).toBe('');
      });
    });

    describe('When the first head fails to merge, then the stop is continued with nothing staged', () => {
      it('Then both tools fire the same hooks at the stop and at the continue', async () => {
        // Arrange
        const dirs = hooked('octopus-mid-hooks', octopusPreLastConflict);
        const sut = rebaseSettled;

        // Act
        await sut(dirs);
        const atStop = [readHookLog(dirs.ours), readHookLog(dirs.theirs)];
        for (const dir of [dirs.ours, dirs.theirs]) truncateHookLog(dir);
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        await rebaseContinue(tsgitAt(dirs.ours));

        // Assert
        expect(atStop[0]).toBe(atStop[1]);
        expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
      });
    });

    describe('When both tools rebase it with merges', () => {
      it('Then the merge hooks fire in git order with the same message bytes and no commit hook', async () => {
        // Arrange
        const dirs = hooked('octopus-merge-hooks');
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        expect(octopusWindow(dirs.ours)).toEqual(octopusWindow(dirs.theirs));
        expect(octopusWindow(dirs.ours)).toEqual([
          ...sizedPair('s1'),
          ...sizedPair('s2'),
          ...sizedPair('p'),
          'pre-merge-commit',
          'prepare-commit-msg MERGE_MSG merge',
          String(OCTOPUS_MESSAGE.length + 1),
          OCTOPUS_MESSAGE,
          'commit-msg MERGE_MSG',
          String(OCTOPUS_MESSAGE.length + 1),
          OCTOPUS_MESSAGE,
          'post-merge 0',
          ...sizedPair('q'),
        ]);
      });
    });

    describe.each(['prepare-commit-msg', 'commit-msg'])('When %s rewrites the message', (hook) => {
      it('Then the merge commit and the reflog agree', async () => {
        // Arrange
        const dirs = hooked(`octopus-rewrite-${hook}`);
        for (const dir of [dirs.ours, dirs.theirs]) setHookFlag(dir, 'rewrite', hook);
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        const mergeEntry = (dir: string) => ({
          message: git(dir, 'log', '-1', '--format=%B', 'HEAD~1'),
          reflog: git(dir, 'reflog', '--format=%gs', 'HEAD')
            .split('\n')
            .filter((l) => l.startsWith('merge '))
            .map((l) => l.replace(/[0-9a-f]{40}/g, '<oid>')),
        });
        expect(mergeEntry(dirs.ours)).toEqual(mergeEntry(dirs.theirs));
        expect(mergeEntry(dirs.ours).message).toContain(`rewritten by ${hook}`);
      });
    });

    describe('When post-merge exits non-zero', () => {
      it('Then both rebases still finish alike', async () => {
        // Arrange
        const dirs = hooked('octopus-post-merge-fails');
        for (const dir of [dirs.ours, dirs.theirs]) setHookFlag(dir, 'fail', 'post-merge');
        const sut = rebaseSettled;

        // Act
        const error = await sut(dirs);

        // Assert
        expect(error).toBeUndefined();
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });

    describe.each([
      { hook: 'pre-merge-commit', source: '' },
      { hook: 'prepare-commit-msg', source: 'merge' },
      { hook: 'commit-msg', source: '' },
    ])('When $hook refuses', ({ hook, source }) => {
      const refuse = async (label: string) => {
        const dirs = hooked(label);
        for (const dir of [dirs.ours, dirs.theirs]) {
          setHookFlag(dir, 'fail', hook, source);
        }
        return { dirs, error: await rebaseSettled(dirs) };
      };

      it('Then both stop with the same state and tsgit throws HOOK_FAILED', async () => {
        // Arrange
        const sut = refuse;

        // Act
        const { dirs, error } = await sut(`octopus-refuse-${hook}`);

        // Assert
        expect((error as TsgitError).data).toMatchObject({
          code: 'HOOK_FAILED',
          hook,
          exitCode: 1,
        });
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
        expect(readGit(dirs.ours, 'MERGE_MSG')).toBe(`${OCTOPUS_MESSAGE}\n\n`);
        expect(readGit(dirs.ours, 'MERGE_HEAD')).toBe(readGit(dirs.theirs, 'MERGE_HEAD'));
        expect(readGit(dirs.ours, 'AUTO_MERGE')).toBeUndefined();
        expect(readGit(dirs.theirs, 'AUTO_MERGE')).toBeUndefined();
      });

      const oid = (dir: string, rev: string): string => git(dir, 'rev-parse', rev).trim();

      /** What the stop's octopus maps to in the post-rewrite calls: the pick the stop left, then the merge it became. */
      const octopusTargets = (dir: string): ReadonlyArray<string> => {
        const original = oid(dir, 'topic@{1}~1');
        return readFileSync(path.join(dir, '.git', 'post-rewrite.out'), 'utf8')
          .split('\n')
          .filter((line) => line.startsWith(`${original} `))
          .map((line) => line.split(' ')[1] as string);
      };

      it.each([
        {
          action: 'continue' as const,
          fired: [...commitPair(OCTOPUS_MESSAGE), ...commitPair('q')],
          targets: (dir: string) => [oid(dir, 'HEAD~1^1'), oid(dir, 'HEAD~1')],
        },
        {
          action: 'skip' as const,
          fired: commitPair('q'),
          targets: (dir: string) => [oid(dir, 'HEAD~1'), oid(dir, 'HEAD~1')],
        },
      ])('Then $action resumes alike on both', async ({ action, fired, targets }) => {
        // Arrange
        const { dirs } = await refuse(`octopus-refuse-${hook}-${action}`);
        for (const dir of [dirs.ours, dirs.theirs]) {
          clearHookFlags(dir);
          truncateHookLog(dir);
        }
        const sut = action === 'continue' ? rebaseContinue : rebaseSkip;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', `--${action}`], { env: DATED_ENV });
        await sut(tsgitAt(dirs.ours));

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(resumeHooks(dirs.ours)).toEqual(resumeHooks(dirs.theirs));
        expect(resumeHooks(dirs.ours)).toEqual(fired);
        expect(rewriteGroups(dirs.ours)).toEqual(rewriteGroups(dirs.theirs));
        expect(octopusTargets(dirs.ours)).toEqual(targets(dirs.ours));
        expect(octopusTargets(dirs.theirs)).toEqual(targets(dirs.theirs));
      });

      it("Then git continuing tsgit's stop, and tsgit continuing git's, agree", async () => {
        // Arrange
        const { dirs } = await refuse(`octopus-refuse-cross-${hook}`);
        for (const dir of [dirs.ours, dirs.theirs]) {
          clearHookFlags(dir);
          truncateHookLog(dir);
        }
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.ours, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.theirs));

        // Assert
        expect(git(dirs.ours, 'log', '--format=%P %s', 'HEAD')).toBe(
          git(dirs.theirs, 'log', '--format=%P %s', 'HEAD'),
        );
        expect(resumeHooks(dirs.ours)).toEqual(resumeHooks(dirs.theirs));
        expect(rewriteGroups(dirs.ours)).toEqual(rewriteGroups(dirs.theirs));
      });
    });

    describe('When commit-msg empties the message', () => {
      const emptied = async (label: string) => {
        const dirs = hooked(label);
        for (const dir of [dirs.ours, dirs.theirs]) setHookFlag(dir, 'empty', 'commit-msg');
        return { dirs, error: await rebaseSettled(dirs) };
      };

      it('Then both stop with the same state and tsgit throws EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange
        const sut = emptied;

        // Act
        const { dirs, error } = await sut('octopus-empty-commit-msg');

        // Assert
        expect((error as TsgitError).data).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(readGit(dirs.ours, 'MERGE_MSG')).toBe(`${OCTOPUS_MESSAGE}\n\n`);
        expect(readGit(dirs.ours, 'MERGE_HEAD')).toBe(readGit(dirs.theirs, 'MERGE_HEAD'));
      });
    });
  });
});

describe('Given an octopus whose pre-merge-commit hook stages a change', () => {
  /** base; s1, s2 off base; topic: p, the octopus of s1 and s2, then nothing. */
  const octopusLast: Shape = (dir) => {
    octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
    commitFile(dir, 'p');
    dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
    advanceMain(dir);
  };

  /** The octopus is a branch point: a side branch forks from it and is merged back after q. */
  const octopusThenSide: Shape = (dir) => {
    octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
    commitFile(dir, 'p');
    dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
    dated(dir, 'checkout', '-q', '-b', 's4');
    commitFile(dir, 's4');
    dated(dir, 'checkout', '-q', 'topic');
    commitFile(dir, 'q');
    dated(dir, 'merge', '-q', '--no-ff', 's4', '-m', 'merge s4');
    advanceMain(dir);
  };

  /** The octopus, then a side branch off base merged into topic. */
  const octopusThenMerge: Shape = (dir) => {
    octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
    commitFile(dir, 'p');
    dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
    dated(dir, 'checkout', '-q', '-b', 's4', 'main');
    commitFile(dir, 's4');
    dated(dir, 'checkout', '-q', 'topic');
    dated(dir, 'merge', '-q', '--no-ff', 's4', '-m', 'merge s4');
    advanceMain(dir);
  };

  /** The octopus, then a merge commit naming s1 again, which changes nothing. */
  const octopusThenRedundantMerge: Shape = (dir) => {
    octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
    commitFile(dir, 'p');
    dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
    const again = dated(dir, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-p', 's1', '-m', 'again');
    dated(dir, 'reset', '-q', '--hard', again.trim());
    advanceMain(dir);
  };

  /** The octopus, then a second octopus of two more side branches. */
  const octopusThenOctopus: Shape = (dir) => {
    octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
    commitFile(dir, 'p');
    dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
    for (const side of ['s3', 's4']) {
      dated(dir, 'checkout', '-q', '-b', side, 'main');
      commitFile(dir, side);
    }
    dated(dir, 'checkout', '-q', 'topic');
    dated(dir, 'merge', '-q', '--no-ff', '-s', 'octopus', 's3', 's4', '-m', 'second octopus');
    advanceMain(dir);
  };

  /** The no-op merge, then a second octopus of two more side branches. */
  const octopusThenRedundantMergeThenOctopus: Shape = (dir) => {
    octopusThenRedundantMerge(dir);
    dated(dir, 'checkout', '-q', 'main');
    for (const side of ['s3', 's4']) {
      dated(dir, 'checkout', '-q', '-b', side, 'main~1');
      commitFile(dir, side);
    }
    dated(dir, 'checkout', '-q', 'topic');
    dated(dir, 'merge', '-q', '--no-ff', '-s', 'octopus', 's3', 's4', '-m', 'second octopus');
  };

  /** The no-op merge, then a two-head merge of one more side branch. */
  const octopusThenRedundantMergeThenTwoHead: Shape = (dir) => {
    octopusThenRedundantMerge(dir);
    dated(dir, 'checkout', '-q', '-b', 's3', 'main~1');
    commitFile(dir, 's3');
    dated(dir, 'checkout', '-q', 'topic');
    dated(dir, 'merge', '-q', '--no-ff', 's3', '-m', 'merge s3');
  };

  /** The no-op merge, then a commit: the staged change must still refuse that pick. */
  const octopusThenRedundantMergeThenPick: Shape = (dir) => {
    octopusThenRedundantMerge(dir);
    dated(dir, 'checkout', '-q', 'topic');
    commitFile(dir, 'r');
    dated(dir, 'checkout', '-q', 'main');
    commitFile(dir, 'm2');
    dated(dir, 'checkout', '-q', 'topic');
  };

  const stagedRebase = async (
    label: string,
    shape: Shape,
    hook: 'pre-merge-commit' | 'post-merge' = 'pre-merge-commit',
  ) => {
    const dirs = setUp(label, shape);
    for (const dir of [dirs.ours, dirs.theirs]) {
      installHookLog(dir, [hook]);
      setHookFlag(dir, 'stage', hook);
    }
    tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '-r', 'main'], { env: DATED_ENV });
    let error: unknown;
    try {
      await rebaseRun(tsgitAt(dirs.ours), { upstream: 'main', rebaseMerges: true });
    } catch (err) {
      error = err;
    }
    return { dirs, error };
  };

  describe('When a pick follows it', () => {
    it('Then both refuse the pick, leave it rescheduled and keep the change staged', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-staged-pick', octopus);

      // Assert
      expect((error as TsgitError).data).toMatchObject({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['z'],
        untracked: [],
      });
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      expect(git(dirs.ours, 'ls-files', '--stage')).toContain('\tz\n');
      expect(readGit(dirs.ours, 'rebase-merge/done')).toBe(
        readGit(dirs.theirs, 'rebase-merge/done'),
      );
      expect(readGit(dirs.ours, 'rebase-merge/git-rebase-todo')).toBe(
        readGit(dirs.theirs, 'rebase-merge/git-rebase-todo'),
      );
      expect(readGit(dirs.ours, 'rebase-merge/rewritten-list')).toBe(
        readGit(dirs.theirs, 'rebase-merge/rewritten-list'),
      );
    });

    it('Then continuing after the change is committed agrees on both', async () => {
      // Arrange
      const { dirs } = await stagedRebase('octopus-staged-continue', octopus);
      for (const dir of [dirs.ours, dirs.theirs]) {
        dated(dir, 'commit', '-q', '-m', 'z');
      }
      const sut = rebaseContinue;

      // Act
      tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
      await sut(tsgitAt(dirs.ours));

      // Assert
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
    });
  });

  describe('When post-merge stages the change and a pick follows', () => {
    it('Then both refuse the pick, leave it rescheduled and keep the change staged', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-post-merge-staged-pick', octopus, 'post-merge');

      // Assert
      expect((error as TsgitError).data).toMatchObject({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['z'],
        untracked: [],
      });
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      expect(git(dirs.ours, 'ls-files', '--stage')).toContain('\tz\n');
      expect(readGit(dirs.ours, 'rebase-merge/done')).toBe(
        readGit(dirs.theirs, 'rebase-merge/done'),
      );
      expect(readGit(dirs.ours, 'rebase-merge/git-rebase-todo')).toBe(
        readGit(dirs.theirs, 'rebase-merge/git-rebase-todo'),
      );
    });
  });

  describe('When the octopus ends the todo', () => {
    it('Then both finish with the change still staged', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-staged-end', octopusLast);

      // Assert
      expect(error).toBeUndefined();
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      expect(git(dirs.ours, 'ls-files', '--stage')).toContain('\tz\n');
    });
  });

  describe('When a label follows it before the next pick', () => {
    it('Then the change survives the label and both refuse the pick alike', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-staged-label', octopusThenSide);

      // Assert
      expect((error as TsgitError).data).toMatchObject({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['z'],
        untracked: [],
      });
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(readGit(dirs.ours, 'rebase-merge/done')).toBe(
        readGit(dirs.theirs, 'rebase-merge/done'),
      );
      expect(readGit(dirs.ours, 'rebase-merge/git-rebase-todo')).toBe(
        readGit(dirs.theirs, 'rebase-merge/git-rebase-todo'),
      );
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
    });
  });

  describe('When a merge that changes the tree follows it', () => {
    it('Then both refuse the merge, leave it rescheduled and keep the change staged', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-staged-merge', octopusThenMerge);

      // Assert
      expect((error as TsgitError).data).toMatchObject({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['z'],
        untracked: [],
      });
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      expect(readGit(dirs.ours, 'rebase-merge/done')).toBe(
        readGit(dirs.theirs, 'rebase-merge/done'),
      );
      expect(readGit(dirs.ours, 'rebase-merge/git-rebase-todo')).toBe(
        readGit(dirs.theirs, 'rebase-merge/git-rebase-todo'),
      );
      expect(readGit(dirs.ours, 'rebase-merge/rewritten-list')).toBe(
        readGit(dirs.theirs, 'rebase-merge/rewritten-list'),
      );
    });
  });

  describe('When a second octopus follows it', () => {
    it('Then both refuse it with the octopus failure and leave no merge message', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-staged-octopus', octopusThenOctopus);

      // Assert
      expect(error).toBeUndefined();
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(readGit(dirs.ours, 'MERGE_MSG')).toBeUndefined();
      expect(readGit(dirs.ours, 'MERGE_HEAD')).toBeUndefined();
      expect(readGit(dirs.ours, 'ORIG_HEAD')).toBeDefined();
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      expect(readGit(dirs.ours, 'rebase-merge/done')).toBe(
        readGit(dirs.theirs, 'rebase-merge/done'),
      );
      expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
    });
  });

  describe('When a merge that changes nothing and then a pick follow it', () => {
    it('Then the change survives the no-op merge and both refuse the pick alike', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut(
        'octopus-staged-noop-pick',
        octopusThenRedundantMergeThenPick,
      );

      // Assert
      expect((error as TsgitError).data).toMatchObject({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['z'],
        untracked: [],
      });
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(readGit(dirs.ours, 'rebase-merge/git-rebase-todo')).toBe(
        readGit(dirs.theirs, 'rebase-merge/git-rebase-todo'),
      );
    });
  });

  describe('When a merge that changes nothing and then an octopus follow it', () => {
    it('Then both refuse the octopus and leave no merge message', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut(
        'octopus-staged-noop-octopus',
        octopusThenRedundantMergeThenOctopus,
      );

      // Assert
      expect(error).toBeUndefined();
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(readGit(dirs.ours, 'MERGE_MSG')).toBeUndefined();
    });
  });

  describe('When a merge that changes nothing and then a two-head merge follow it', () => {
    it('Then both refuse the merge alike', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut(
        'octopus-staged-noop-twohead',
        octopusThenRedundantMergeThenTwoHead,
      );

      // Assert
      expect((error as TsgitError).data).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
    });
  });

  describe('When a merge that changes nothing follows it', () => {
    it('Then both let it through and finish with the change still staged', async () => {
      // Arrange
      const sut = stagedRebase;

      // Act
      const { dirs, error } = await sut('octopus-staged-noop', octopusThenRedundantMerge);

      // Assert
      expect(error).toBeUndefined();
      expect(git(dirs.ours, 'log', '--format=%H %P', 'HEAD')).toBe(
        git(dirs.theirs, 'log', '--format=%H %P', 'HEAD'),
      );
      expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      expect(git(dirs.ours, 'ls-files', '--stage')).toContain('\tz\n');
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('Given a forked topic under logging pick hooks', () => {
  const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];
  type Dirs = { ours: string; theirs: string };

  const hookedFork = (label: string, shape: Shape = forked(), hooks = COMMIT_HOOKS): Dirs => {
    const dirs = setUp(label, shape);
    for (const dir of [dirs.ours, dirs.theirs]) {
      installHookLog(dir, hooks);
      installPostRewriteLog(dir);
    }
    return dirs;
  };

  const rebaseSettled = async (dirs: Dirs, merges = false): Promise<unknown> => {
    tryRunGitWithExit(['-C', dirs.theirs, 'rebase', ...(merges ? ['-r'] : []), 'main'], {
      env: DATED_ENV,
    });
    try {
      await rebaseRun(tsgitAt(dirs.ours), {
        upstream: 'main',
        ...(merges ? { rebaseMerges: true } : {}),
      });
    } catch (err) {
      return err;
    }
    return undefined;
  };

  const newCommits = (dir: string): ReadonlyArray<string> =>
    git(dir, 'rev-list', '--reverse', 'main..HEAD').trim().split('\n').filter(Boolean);

  const commitBytes = (dir: string): string =>
    newCommits(dir)
      .map((oid) => git(dir, 'cat-file', 'commit', oid))
      .join('\n--\n');

  const treeNames = (dir: string): ReadonlyArray<string> =>
    newCommits(dir).map((oid) => git(dir, 'ls-tree', '-r', '--name-only', oid));

  const reflogSubjects = (dir: string): string => git(dir, 'reflog', '--format=%gs', 'HEAD');

  const setBoth = (dirs: Dirs, set: (dir: string) => void): void => {
    for (const dir of [dirs.ours, dirs.theirs]) set(dir);
  };

  const hookLines = (dir: string): ReadonlyArray<string> =>
    readHookLog(dir)
      .split('\n')
      .filter((line) => line !== '');

  /** git's editor template (comment lines, the sizes they change, blanks) is the only difference on a resume. */
  const resumedHookLines = (dir: string): ReadonlyArray<string> =>
    hookLines(dir).filter((line) => !line.startsWith('#') && !/^[0-9]+$/.test(line));

  describe('When every commit hook is installed', () => {
    it('Then the logs are equal and hold four prepare-commit-msg and post-commit pairs only', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-all');
      const sut = rebaseSettled;

      // Act
      const error = await sut(dirs);

      // Assert
      expect(error).toBeUndefined();
      expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
      const names = hookLines(dirs.ours);
      expect(names.filter((line) => line.startsWith('post-commit'))).toHaveLength(4);
      expect(names.filter((line) => line.startsWith('prepare-commit-msg'))).toHaveLength(4);
      expect(names.filter((line) => /^(pre-commit|commit-msg)/.test(line))).toEqual([]);
    });
  });

  describe('When prepare-commit-msg rewrites the message', () => {
    it('Then the messages and the reflog agree', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-rewrite');
      setBoth(dirs, (dir) => setHookFlag(dir, 'rewrite', 'prepare-commit-msg'));
      const sut = rebaseSettled;

      // Act
      await sut(dirs);

      // Assert
      const log = (dir: string) => git(dir, 'log', '--format=%B', 'HEAD');
      expect(log(dirs.ours)).toBe(log(dirs.theirs));
      expect(log(dirs.ours)).toContain('rewritten by prepare-commit-msg');
      expect(reflogSubjects(dirs.ours)).toBe(reflogSubjects(dirs.theirs));
    });
  });

  describe('When prepare-commit-msg appends a comment and trailing blanks', () => {
    it('Then the commit bytes agree', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-append');
      setBoth(dirs, (dir) => setHookFlag(dir, 'append', 'prepare-commit-msg'));
      const sut = rebaseSettled;

      // Act
      await sut(dirs);

      // Assert
      expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
      expect(commitBytes(dirs.ours)).toContain('# a note');
    });
  });

  describe.each(['strip', 'whitespace', 'scissors', 'verbatim', 'bogus'])(
    'When commit.cleanup is %s and the hook appends a comment',
    (mode) => {
      it('Then the commit bytes agree', async () => {
        // Arrange
        const dirs = hookedFork(`pick-hooks-cleanup-${mode}`);
        setBoth(dirs, (dir) => {
          dated(dir, 'config', 'commit.cleanup', mode);
          setHookFlag(dir, 'append', 'prepare-commit-msg');
        });
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
      });
    },
  );

  describe('When no hook is installed and commit.cleanup is strip over a kept comment', () => {
    it('Then the commit bytes agree', async () => {
      // Arrange
      const withKeptComment: Shape = (dir) => {
        forked()(dir);
        writeFileSync(path.join(dir, 'c4'), 'c4\n');
        dated(dir, 'add', 'c4');
        dated(dir, 'commit', '-q', '--cleanup=verbatim', '-m', 'c4\n\n# kept comment');
      };
      const dirs = setUp('pick-hooks-kept-comment', withKeptComment);
      setBoth(dirs, (dir) => dated(dir, 'config', 'commit.cleanup', 'strip'));
      const sut = rebaseSettled;

      // Act
      await sut(dirs);

      // Assert
      expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
    });
  });

  describe('When commit.cleanup is strip and core.commentChar names another character', () => {
    it('Then the commit bytes agree', async () => {
      // Arrange
      const withBothCommentLines: Shape = (dir) => {
        forked()(dir);
        writeFileSync(path.join(dir, 'c4'), 'c4\n');
        dated(dir, 'add', 'c4');
        dated(dir, 'commit', '-q', '--cleanup=verbatim', '-m', 's\n\n# h\n; semi\n');
      };
      const dirs = setUp('pick-hooks-comment-char', withBothCommentLines);
      setBoth(dirs, (dir) => {
        dated(dir, 'config', 'commit.cleanup', 'strip');
        dated(dir, 'config', 'core.commentChar', ';');
      });
      const sut = rebaseSettled;

      // Act
      await sut(dirs);

      // Assert
      expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
      expect(commitBytes(dirs.ours)).toContain('# h');
      expect(commitBytes(dirs.ours)).not.toContain('; semi');
    });
  });

  describe('When the hook empties the message', () => {
    it('Then the empty commits and the reflog lines agree and nothing throws', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-empty');
      setBoth(dirs, (dir) => setHookFlag(dir, 'empty', 'prepare-commit-msg'));
      const sut = rebaseSettled;

      // Act
      const error = await sut(dirs);

      // Assert
      expect(error).toBeUndefined();
      expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
      expect(reflogSubjects(dirs.ours)).toBe(reflogSubjects(dirs.theirs));
      expect(reflogSubjects(dirs.ours)).toContain('rebase (pick):\n');
    });
  });

  describe('When commit.cleanup is strip and the hook leaves only a comment', () => {
    it('Then the empty commits and the reflog lines agree and nothing throws', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-comment-only');
      setBoth(dirs, (dir) => {
        dated(dir, 'config', 'commit.cleanup', 'strip');
        writeFileSync(
          path.join(dir, '.git', 'hooks', 'prepare-commit-msg'),
          '#!/bin/sh\nprintf "# only\\n" > "$1"\n',
          { mode: 0o755 },
        );
      });
      const sut = rebaseSettled;

      // Act
      const error = await sut(dirs);

      // Assert
      expect(error).toBeUndefined();
      expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
      expect(reflogSubjects(dirs.ours)).toBe(reflogSubjects(dirs.theirs));
    });
  });

  describe.each([
    { name: 'no hook', prepare: (_dir: string) => undefined },
    {
      name: 'a post-commit hook only',
      prepare: (dir: string) => installHookLog(dir, ['post-commit']),
    },
    {
      name: 'a non-executable prepare-commit-msg',
      prepare: (dir: string) => {
        installHookLog(dir, ['prepare-commit-msg']);
        chmodSync(path.join(dir, '.git', 'hooks', 'prepare-commit-msg'), 0o644);
      },
    },
    {
      name: 'an empty core.hooksPath',
      prepare: (dir: string) => {
        installHookLog(dir, ['prepare-commit-msg']);
        dated(dir, 'config', 'core.hooksPath', '');
      },
    },
    {
      name: 'a prepare-commit-msg hook',
      prepare: (dir: string) => installHookLog(dir, ['prepare-commit-msg']),
    },
  ])('When the rebase runs with $name', ({ name, prepare }) => {
    it('Then COMMIT_EDITMSG holds the same bytes', async () => {
      // Arrange
      const dirs = setUp(`pick-hooks-editmsg-${name.replace(/\W+/g, '-')}`, forked());
      setBoth(dirs, prepare);
      const sut = rebaseSettled;

      // Act
      await sut(dirs);

      // Assert
      expect(editMessage(dirs.ours)).toBe(editMessage(dirs.theirs));
    });
  });

  describe.each([
    { pick: 'c2', merges: false },
    { pick: 'c2', merges: true },
    { pick: 'y', merges: true },
  ])(
    'When prepare-commit-msg refuses the $pick pick (rebaseMerges $merges)',
    ({ pick, merges }) => {
      it('Then both stop on the pick with the same state and tsgit throws HOOK_FAILED', async () => {
        // Arrange
        const dirs = hookedFork(`pick-hooks-refuse-${pick}-${merges}`);
        setBoth(dirs, (dir) =>
          writeFileSync(path.join(dir, '.git', 'hook-refuse-subject-prepare-commit-msg'), pick),
        );
        const sut = rebaseSettled;

        // Act
        const error = await sut(dirs, merges);

        // Assert
        expect((error as TsgitError).data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
        const log = readHookLog(dirs.ours);
        expect(log.lastIndexOf('post-commit')).toBeLessThan(log.lastIndexOf('prepare-commit-msg'));
      });
    },
  );

  describe.each([
    {
      action: 'continue',
      gitArgs: ['--continue'],
      run: (dir: string) => rebaseContinue(tsgitAt(dir)),
    },
    { action: 'skip', gitArgs: ['--skip'], run: (dir: string) => rebaseSkip(tsgitAt(dir)) },
    { action: 'abort', gitArgs: ['--abort'], run: (dir: string) => rebaseAbort(tsgitAt(dir)) },
  ])('When both tools $action after the refused pick', ({ action, gitArgs, run }) => {
    it('Then the history, the reflog, the hook log and the post-rewrite groups agree', async () => {
      // Arrange
      const dirs = hookedFork(`pick-hooks-after-${action}`);
      setBoth(dirs, (dir) => setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', 'c2'));
      await rebaseSettled(dirs);
      setBoth(dirs, (dir) => {
        clearHookFlags(dir);
        truncateHookLog(dir);
      });
      const sut = run;

      // Act
      tryRunGitWithExit(['-C', dirs.theirs, 'rebase', ...gitArgs], { env: DATED_ENV });
      await sut(dirs.ours);

      // Assert
      expect(git(dirs.ours, 'log', '--format=%H %P %s', 'HEAD')).toBe(
        git(dirs.theirs, 'log', '--format=%H %P %s', 'HEAD'),
      );
      expect(git(dirs.ours, 'reflog', '--format=%H %gs', 'HEAD')).toBe(
        git(dirs.theirs, 'reflog', '--format=%H %gs', 'HEAD'),
      );
      expect(resumedHookLines(dirs.ours)).toEqual(resumedHookLines(dirs.theirs));
      expect(readGit(dirs.ours, 'post-rewrite.out')).toBe(readGit(dirs.theirs, 'post-rewrite.out'));
    });
  });

  describe('When git continues the stop tsgit left and tsgit continues the stop git left', () => {
    it('Then the histories and the hook logs agree', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-cross');
      setBoth(dirs, (dir) => setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', 'c2'));
      await rebaseSettled(dirs);
      setBoth(dirs, (dir) => {
        clearHookFlags(dir);
        truncateHookLog(dir);
      });
      const sut = rebaseContinue;

      // Act
      tryRunGitWithExit(['-C', dirs.ours, 'rebase', '--continue'], { env: DATED_ENV });
      await sut(tsgitAt(dirs.theirs));

      // Assert
      expect(git(dirs.ours, 'log', '--format=%P %s', 'HEAD')).toBe(
        git(dirs.theirs, 'log', '--format=%P %s', 'HEAD'),
      );
      expect(resumedHookLines(dirs.ours)).toEqual(resumedHookLines(dirs.theirs));
    });
  });

  describe('When post-commit exits non-zero', () => {
    it('Then both rebases finish alike', async () => {
      // Arrange
      const dirs = hookedFork('pick-hooks-post-commit-fails');
      setBoth(dirs, (dir) => setHookFlag(dir, 'fail', 'post-commit'));
      const sut = rebaseSettled;

      // Act
      const error = await sut(dirs);

      // Assert
      expect(error).toBeUndefined();
      expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
    });
  });

  describe('When the first post-commit installs a prepare-commit-msg hook', () => {
    it('Then both tools fire it from the second pick on', async () => {
      // Arrange
      const dirs = setUp('pick-hooks-late-install', forked());
      setBoth(dirs, (dir) => {
        writeFileSync(
          path.join(dir, '.git', 'hooks', 'post-commit'),
          [
            '#!/bin/sh',
            'G="$(git rev-parse --git-dir)"',
            'echo post-commit >> "$G/hook.log"',
            'printf \'#!/bin/sh\\necho prepare-commit-msg >> "$(git rev-parse --git-dir)/hook.log"\\n\' > "$G/hooks/prepare-commit-msg"',
            'chmod 755 "$G/hooks/prepare-commit-msg"',
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
      });
      const sut = rebaseSettled;

      // Act
      await sut(dirs);

      // Assert
      expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
      expect(hookLines(dirs.ours)).toContain('prepare-commit-msg');
    });
  });

  describe.each(['prepare-commit-msg', 'post-commit'])('When %s stages a file', (hook) => {
    it('Then the new commits hold the same files and none holds the staged one', async () => {
      // Arrange
      const dirs = hookedFork(`pick-hooks-stage-${hook}`);
      setBoth(dirs, (dir) => setHookFlag(dir, 'stage', hook));
      const sut = rebaseSettled;

      // Act
      const error = await sut(dirs);

      // Assert
      expect(error).toBeUndefined();
      expect(treeNames(dirs.ours)).toEqual(treeNames(dirs.theirs));
      expect(treeNames(dirs.ours)[0]).not.toContain('z');
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a forked topic whose merge is recreated under logging hooks',
  () => {
    const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];
    const MERGE_SUBJECT = "Merge branch 'side' into topic";
    type Dirs = { ours: string; theirs: string };

    const hookedFork = (label: string, shape: Shape = forked(), hooks = COMMIT_HOOKS): Dirs => {
      const dirs = setUp(label, shape);
      for (const dir of [dirs.ours, dirs.theirs]) {
        installHookLog(dir, hooks);
        installPostRewriteLog(dir);
      }
      return dirs;
    };

    const setBoth = (dirs: Dirs, set: (dir: string) => void): void => {
      for (const dir of [dirs.ours, dirs.theirs]) set(dir);
    };

    const rebaseSettled = async (dirs: Dirs): Promise<unknown> => {
      tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '-r', 'main'], { env: DATED_ENV });
      try {
        await rebaseRun(tsgitAt(dirs.ours), { upstream: 'main', rebaseMerges: true });
      } catch (err) {
        return err;
      }
      return undefined;
    };

    const newCommits = (dir: string): ReadonlyArray<string> =>
      git(dir, 'rev-list', '--reverse', 'main..HEAD').trim().split('\n').filter(Boolean);

    const commitBytes = (dir: string): string =>
      newCommits(dir)
        .map((oid) => git(dir, 'cat-file', 'commit', oid))
        .join('\n--\n');

    const mergeBody = (dir: string): string => git(dir, 'log', '-1', '--format=%B', 'HEAD~1');

    const reflogSubjects = (dir: string): string => git(dir, 'reflog', '--format=%gs', 'HEAD');

    const refuseMerge = async (label: string) => {
      const dirs = hookedFork(label);
      setBoth(dirs, (dir) =>
        setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', MERGE_SUBJECT),
      );
      return { dirs, error: await rebaseSettled(dirs) };
    };

    const resumedHookLines = (dir: string): ReadonlyArray<string> =>
      readHookLog(dir)
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line));

    describe('When every commit hook is installed', () => {
      it('Then the logs are equal and hold five pairs, the merge fourth', async () => {
        // Arrange
        const dirs = hookedFork('merge-hooks-all');
        const sut = rebaseSettled;

        // Act
        const error = await sut(dirs);

        // Assert
        expect(error).toBeUndefined();
        expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
        const lines = readHookLog(dirs.ours)
          .split('\n')
          .filter((line) => line.startsWith('prepare-commit-msg') || line === 'post-commit');
        expect(lines).toHaveLength(10);
        expect(lines.slice(6, 8)).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG message',
          'post-commit',
        ]);
        expect(readHookLog(dirs.ours)).toContain(`\n${MERGE_SUBJECT}\n`);
      });
    });

    describe('When prepare-commit-msg rewrites the message', () => {
      it('Then the bodies and the reflog agree, the merge included', async () => {
        // Arrange
        const dirs = hookedFork('merge-hooks-rewrite');
        setBoth(dirs, (dir) => setHookFlag(dir, 'rewrite', 'prepare-commit-msg'));
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
        expect(reflogSubjects(dirs.ours)).toBe(reflogSubjects(dirs.theirs));
        expect(reflogSubjects(dirs.ours)).toContain(
          'rebase (merge): rewritten by prepare-commit-msg',
        );
      });
    });

    describe.each(['strip', 'whitespace', 'scissors', 'verbatim', 'bogus'])(
      'When commit.cleanup is %s and the hook appends a comment',
      (mode) => {
        it('Then the merge body and the commit bytes agree', async () => {
          // Arrange
          const dirs = hookedFork(`merge-hooks-cleanup-${mode}`);
          setBoth(dirs, (dir) => {
            dated(dir, 'config', 'commit.cleanup', mode);
            setHookFlag(dir, 'append', 'prepare-commit-msg');
          });
          const sut = rebaseSettled;

          // Act
          await sut(dirs);

          // Assert
          expect(mergeBody(dirs.ours)).toBe(mergeBody(dirs.theirs));
          expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
        });
      },
    );

    describe('When commit.cleanup is strip and core.commentChar names another character', () => {
      it('Then the merge body and the commit bytes agree', async () => {
        // Arrange
        const dirs = hookedFork('merge-hooks-comment-char');
        setBoth(dirs, (dir) => {
          dated(dir, 'config', 'commit.cleanup', 'strip');
          dated(dir, 'config', 'core.commentChar', ';');
          writeFileSync(
            path.join(dir, '.git', 'hooks', 'prepare-commit-msg'),
            '#!/bin/sh\nprintf "s\\n\\n# h\\n; semi\\n" > "$1"\n',
            { mode: 0o755 },
          );
        });
        const sut = rebaseSettled;

        // Act
        await sut(dirs);

        // Assert
        expect(mergeBody(dirs.ours)).toBe(mergeBody(dirs.theirs));
        expect(commitBytes(dirs.ours)).toBe(commitBytes(dirs.theirs));
        expect(mergeBody(dirs.ours)).toContain('# h');
        expect(mergeBody(dirs.ours)).not.toContain('; semi');
      });
    });

    describe('When the hook empties the message', () => {
      it('Then the empty merge and the reflog lines agree and nothing throws', async () => {
        // Arrange
        const dirs = hookedFork('merge-hooks-empty');
        setBoth(dirs, (dir) => setHookFlag(dir, 'empty', 'prepare-commit-msg'));
        const sut = rebaseSettled;

        // Act
        const error = await sut(dirs);

        // Assert
        expect(error).toBeUndefined();
        expect(mergeBody(dirs.ours)).toBe(mergeBody(dirs.theirs));
        expect(reflogSubjects(dirs.ours)).toBe(reflogSubjects(dirs.theirs));
        expect(reflogSubjects(dirs.ours)).toContain('rebase (merge):\n');
      });
    });

    describe('When only post-commit is installed and the merge is the topic tip', () => {
      it('Then COMMIT_EDITMSG holds the merge message on both', async () => {
        // Arrange
        const dirs = hookedFork('merge-hooks-editmsg', forked({ mergeIsTip: true }), [
          'post-commit',
        ]);
        const sut = rebaseSettled;

        // Act
        const error = await sut(dirs);

        // Assert
        expect(error).toBeUndefined();
        expect(editMessage(dirs.ours)).toBe(editMessage(dirs.theirs));
        expect(editMessage(dirs.ours)).toBe(`${MERGE_SUBJECT}\n`);
      });
    });

    describe('When prepare-commit-msg refuses the merge', () => {
      it('Then both stop on the merge with the same state and tsgit throws HOOK_FAILED', async () => {
        // Arrange
        const sut = refuseMerge;

        // Act
        const { dirs, error } = await sut('merge-hooks-refuse');

        // Assert
        expect((error as TsgitError).data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(readHookLog(dirs.ours)).toBe(readHookLog(dirs.theirs));
        expect(readGit(dirs.ours, 'MERGE_MODE')).toBe('no-ff');
      });
    });

    describe.each([
      {
        action: 'continue',
        gitArgs: ['--continue'],
        run: (dir: string) => rebaseContinue(tsgitAt(dir)),
      },
      { action: 'skip', gitArgs: ['--skip'], run: (dir: string) => rebaseSkip(tsgitAt(dir)) },
    ])('When both tools $action after the refused merge', ({ action, gitArgs, run }) => {
      it('Then the history, the reflog, the hook log and the post-rewrite groups agree', async () => {
        // Arrange
        const { dirs } = await refuseMerge(`merge-hooks-after-${action}`);
        setBoth(dirs, (dir) => {
          clearHookFlags(dir);
          truncateHookLog(dir);
        });
        const sut = run;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', ...gitArgs], { env: DATED_ENV });
        await sut(dirs.ours);

        // Assert
        expect(git(dirs.ours, 'log', '--format=%H %P %s', 'HEAD')).toBe(
          git(dirs.theirs, 'log', '--format=%H %P %s', 'HEAD'),
        );
        expect(git(dirs.ours, 'reflog', '--format=%H %gs', 'HEAD')).toBe(
          git(dirs.theirs, 'reflog', '--format=%H %gs', 'HEAD'),
        );
        expect(resumedHookLines(dirs.ours)).toEqual(resumedHookLines(dirs.theirs));
        expect(readGit(dirs.ours, 'post-rewrite.out')).toBe(
          readGit(dirs.theirs, 'post-rewrite.out'),
        );
      });
    });

    describe('When git continues the stop tsgit left and tsgit continues the stop git left', () => {
      it('Then the histories and the hook logs agree', async () => {
        // Arrange
        const { dirs } = await refuseMerge('merge-hooks-cross');
        setBoth(dirs, (dir) => {
          clearHookFlags(dir);
          truncateHookLog(dir);
        });
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.ours, 'rebase', '--continue'], { env: DATED_ENV });
        await sut(tsgitAt(dirs.theirs));

        // Assert
        expect(git(dirs.ours, 'log', '--format=%P %s', 'HEAD')).toBe(
          git(dirs.theirs, 'log', '--format=%P %s', 'HEAD'),
        );
        expect(resumedHookLines(dirs.ours)).toEqual(resumedHookLines(dirs.theirs));
      });
    });

    describe.each(['prepare-commit-msg', 'post-commit'])('When %s stages a file', (hook) => {
      it('Then every new commit holds the same files, the merge included', async () => {
        // Arrange
        const dirs = hookedFork(`merge-hooks-stage-${hook}`, forked({ sideOffC2: true }));
        setBoth(dirs, (dir) => setHookFlag(dir, 'stage', hook));
        const sut = rebaseSettled;

        // Act
        const error = await sut(dirs);

        // Assert
        const trees = (dir: string) =>
          newCommits(dir).map((oid) => git(dir, 'ls-tree', '-r', '--name-only', oid));
        expect(error).toBeUndefined();
        expect(trees(dirs.ours)).toEqual(trees(dirs.theirs));
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a post-commit hook that touches the index before a merge line',
  () => {
    type SideKind = 'adds-y-and-z' | 'edits-c1';

    /** topic: c1, side off c1 (adds y and z, or edits c1), c2, the merge of side, c3; main gains u1. */
    const hookedFork =
      (side: SideKind): Shape =>
      (dir) => {
        commitFile(dir, 'base');
        dated(dir, 'checkout', '-q', '-b', 'topic');
        commitFile(dir, 'c1');
        dated(dir, 'checkout', '-q', '-b', 'side');
        if (side === 'edits-c1') {
          commitFile(dir, 'c1', 'c1\nside\n');
        } else {
          commitFile(dir, 'y', 's\n');
          commitFile(dir, 'z', 'zs\n');
        }
        dated(dir, 'checkout', '-q', 'topic');
        commitFile(dir, 'c2', 't\n');
        dated(dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic");
        commitFile(dir, 'c3');
        dated(dir, 'checkout', '-q', 'main');
        commitFile(dir, 'u1', 's\n');
        dated(dir, 'checkout', '-q', 'topic');
      };

    /** A `post-commit` hook running `action` after the commit whose subject is `subject`. */
    const installActionHook = (dir: string, subject: string, action: string): void => {
      writeFileSync(
        path.join(dir, '.git', 'hooks', 'post-commit'),
        `#!/bin/sh\n[ "$(git log -1 --format=%s)" = "${subject}" ] && { ${action} ; }\nexit 0\n`,
        { mode: 0o755 },
      );
    };

    const settle = async (
      label: string,
      shape: Shape,
      hook: { subject: string; action: string },
      rebaseArgs: {
        gitArgs: ReadonlyArray<string>;
        input: RebaseRunInput | ((ours: string) => RebaseRunInput);
        gitEnv?: NodeJS.ProcessEnv;
      } = {
        gitArgs: ['-r'],
        input: { upstream: 'main', rebaseMerges: true },
      },
    ) => {
      const dirs = setUp(label, shape);
      for (const dir of [dirs.ours, dirs.theirs]) installActionHook(dir, hook.subject, hook.action);
      const { exitCode: gitExit } = tryRunGitWithExit(
        ['-C', dirs.theirs, 'rebase', ...rebaseArgs.gitArgs, 'main'],
        { env: { ...DATED_ENV, ...rebaseArgs.gitEnv } },
      );
      const { input } = rebaseArgs;
      let error: unknown;
      let result: RebaseResult | undefined;
      try {
        result = await rebaseRun(
          tsgitAt(dirs.ours),
          typeof input === 'function' ? input(dirs.ours) : input,
        );
      } catch (err) {
        error = err;
      }
      return { dirs, error, result, gitExit };
    };

    const slug = (title: string): string => title.replace(/[^a-z]+/gi, '-');
    const status = (dir: string): string => git(dir, 'status', '--porcelain');
    const headFiles = (dir: string): string => git(dir, 'ls-tree', '-r', 'HEAD');
    const rebaseDirKept = (dir: string): boolean =>
      existsSync(path.join(dir, '.git', 'rebase-merge'));

    const MERGED_ROWS = [
      ['a staged edit of a path the merge leaves alone', 'echo m >> c1 && git add c1'],
      ['a staged deletion of a path the merge leaves alone', 'git rm -q c1'],
      ['a staged addition the merge does not write', 'echo w > w && git add w'],
      ['an index removal of a path the merge leaves alone', 'git rm -q --cached c1'],
    ] as const;

    describe.each(MERGED_ROWS)('When it stages %s', (title, action) => {
      it('Then the merge ignores it and both leave the change in the work tree only', async () => {
        // Arrange
        const sut = settle;

        // Act
        const { dirs, error, result, gitExit } = await sut(
          `hook-merged-${slug(title)}`,
          hookedFork('adds-y-and-z'),
          {
            subject: 'c2',
            action,
          },
        );

        // Assert
        expect(error).toBeUndefined();
        expect(result?.kind).toBe('rebased');
        expect(gitExit).toBe(0);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(status(dirs.ours)).toBe(status(dirs.theirs));
        expect(git(dirs.ours, 'diff-files', '--name-only')).toBe(
          git(dirs.theirs, 'diff-files', '--name-only'),
        );
        expect(headFiles(dirs.ours)).toBe(headFiles(dirs.theirs));
      });
    });

    const REFUSED_ROWS = [
      [
        'a staged addition of the bytes the merge adds',
        'echo zs > z && git add z',
        'adds-y-and-z',
        [],
        ['z'],
      ],
      [
        'a staged addition of other bytes at a path the merge adds',
        'echo junk > z && git add z',
        'adds-y-and-z',
        [],
        ['z'],
      ],
      [
        'a staged addition at another path the merge adds',
        'echo m > y && git add y',
        'adds-y-and-z',
        [],
        ['y'],
      ],
      ['an untracked file at a path the merge adds', 'echo junk > z', 'adds-y-and-z', [], ['z']],
      ['a work-tree edit of a path the merge changes', 'echo m >> c1', 'edits-c1', ['c1'], []],
    ] as const;

    describe.each(REFUSED_ROWS)(
      'When it leaves %s',
      (title, action, side, localChanges, untracked) => {
        it('Then both refuse the merge, keep rebase-merge and leave MERGE_HEAD and MERGE_MODE', async () => {
          // Arrange
          const sut = settle;

          // Act
          const { dirs, error, gitExit } = await sut(
            `hook-refused-${slug(title)}`,
            hookedFork(side),
            { subject: 'c2', action },
          );

          // Assert
          expect((error as TsgitError).data).toMatchObject({
            code: 'WORKING_TREE_DIRTY',
            localChanges,
            untracked,
          });
          expect(gitExit).not.toBe(0);
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
          expect(status(dirs.ours)).toBe(status(dirs.theirs));
          expect(rebaseDirKept(dirs.ours)).toBe(true);
          expect(readGit(dirs.ours, 'MERGE_HEAD')).toBe(readGit(dirs.theirs, 'MERGE_HEAD'));
          expect(readGit(dirs.ours, 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/);
          expect(readGit(dirs.ours, 'MERGE_MODE')).toBe(readGit(dirs.theirs, 'MERGE_MODE'));
          expect(readGit(dirs.ours, 'MERGE_MODE')).toBe('no-ff');
        });
      },
    );

    /** base; a, b, c on topic; u1 on main: a plain replay of three picks. */
    const threePicks: Shape = (dir) => {
      commitFile(dir, 'base');
      dated(dir, 'checkout', '-q', '-b', 'topic');
      for (const file of ['a', 'b', 'c']) commitFile(dir, file);
      dated(dir, 'checkout', '-q', 'main');
      commitFile(dir, 'u1');
      dated(dir, 'checkout', '-q', 'topic');
    };

    describe('When a pick stages a change and the next pick leaves it alone', () => {
      it('Then both fold the change into the next commit instead of refusing it', async () => {
        // Arrange
        const sut = settle;

        // Act
        const { dirs, error, result, gitExit } = await sut(
          'hook-pick-pick',
          threePicks,
          { subject: 'a', action: 'echo w > w && git add w' },
          { gitArgs: [], input: { upstream: 'main' } },
        );

        // Assert
        expect(error).toBeUndefined();
        expect(result?.kind).toBe('rebased');
        expect(gitExit).toBe(0);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-tree', '--name-only', '-r', 'HEAD~1')).toContain('w');
      });
    });

    /** base with f; topic: a, then a commit that adds g or edits f; main gains u1. */
    const pickAfterHook =
      (next: 'adds-g' | 'edits-f'): Shape =>
      (dir) => {
        commitFile(dir, 'base');
        commitFile(dir, 'f', 'f\n');
        dated(dir, 'checkout', '-q', '-b', 'topic');
        commitFile(dir, 'a');
        if (next === 'adds-g') commitFile(dir, 'g');
        else commitFile(dir, 'f', 'f\nnext\n');
        dated(dir, 'checkout', '-q', 'main');
        commitFile(dir, 'u1', 's\n');
        dated(dir, 'checkout', '-q', 'topic');
      };

    const WRITTEN_PATH_ROWS = [
      ['a staged addition of a path the next pick adds', 'echo x > g && git add g', 'adds-g', 'g'],
      ['a staged edit of a path the next pick edits', 'echo x >> f && git add f', 'edits-f', 'f'],
      ['a staged deletion of a path the next pick edits', 'git rm -q f', 'edits-f', 'f'],
    ] as const;

    const REBASE_FLAVOURS = [
      ['a plain rebase', [], { upstream: 'main' }],
      ['a rebase with rebaseMerges', ['-r'], { upstream: 'main', rebaseMerges: true }],
    ] as const;

    describe.each(WRITTEN_PATH_ROWS)('When a pick stages %s', (title, action, next, path) => {
      describe.each(REBASE_FLAVOURS)('And it is replayed by %s', (flavour, gitArgs, input) => {
        it('Then both refuse that pick, reschedule it and keep the stop state', async () => {
          // Arrange
          const sut = settle;

          // Act
          const { dirs, error, gitExit } = await sut(
            `hook-written-${slug(title)}-${slug(flavour)}`,
            pickAfterHook(next),
            { subject: 'a', action },
            { gitArgs, input },
          );

          // Assert
          expect((error as TsgitError).data).toMatchObject({
            code: 'WORKING_TREE_DIRTY',
            localChanges: [path],
            untracked: [],
          });
          expect(gitExit).not.toBe(0);
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
          expect(status(dirs.ours)).toBe(status(dirs.theirs));
          expect(rebaseDirKept(dirs.ours)).toBe(true);
          expect(readGit(dirs.ours, 'REBASE_HEAD')).toMatch(/^[0-9a-f]{40}\n$/);
        });
      });
    });

    const INTERACTIVE_VERBS = ['pick', 'fixup'] as const;

    describe.each(INTERACTIVE_VERBS)(
      'When a pick stages an addition of a path an interactive %s writes',
      (verb) => {
        it('Then both refuse that line, reschedule it and keep the stop state', async () => {
          // Arrange
          const sut = settle;

          // Act
          const { dirs, error, gitExit } = await sut(
            `hook-interactive-${verb}`,
            pickAfterHook('adds-g'),
            { subject: 'a', action: 'echo x > g && git add g' },
            {
              gitArgs: ['-i'],
              gitEnv: { GIT_SEQUENCE_EDITOR: `sed -i.bak -e '/ g$/s/^pick/${verb}/'` },
              input: (ours) => ({
                upstream: 'main',
                interactive: [
                  { action: 'pick', oid: git(ours, 'rev-parse', 'topic~1').trim() },
                  { action: verb, oid: git(ours, 'rev-parse', 'topic').trim() },
                ],
              }),
            },
          );

          // Assert
          expect((error as TsgitError).data).toMatchObject({
            code: 'WORKING_TREE_DIRTY',
            localChanges: ['g'],
            untracked: [],
          });
          expect(gitExit).not.toBe(0);
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
          expect(status(dirs.ours)).toBe(status(dirs.theirs));
          expect(rebaseDirKept(dirs.ours)).toBe(true);
          expect(readGit(dirs.ours, 'REBASE_HEAD')).toMatch(/^[0-9a-f]{40}\n$/);
        });
      },
    );

    describe('When a merge stages an addition of a path the next pick adds', () => {
      it('Then both refuse that pick, reschedule it and keep the stop state', async () => {
        // Arrange
        const sut = settle;

        // Act
        const { dirs, error, gitExit } = await sut(
          'hook-merge-then-pick',
          hookedFork('adds-y-and-z'),
          {
            subject: "Merge branch 'side' into topic",
            action: 'echo x > c3 && git add c3',
          },
        );

        // Assert
        expect((error as TsgitError).data).toMatchObject({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['c3'],
          untracked: [],
        });
        expect(gitExit).not.toBe(0);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(status(dirs.ours)).toBe(status(dirs.theirs));
        expect(rebaseDirKept(dirs.ours)).toBe(true);
      });
    });

    /** base; s1, s2 off base; topic: p, the octopus of s1 and s2, q, r; main gains m. */
    const octopusThenTwoPicks: Shape = (dir) => {
      octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['s2', 's2\n'] });
      commitFile(dir, 'p');
      dated(dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE);
      commitFile(dir, 'q');
      commitFile(dir, 'r');
      advanceMain(dir);
    };

    describe('When a pick after an octopus stages a change and the next pick leaves it alone', () => {
      it('Then both fold the change into that commit instead of refusing it', async () => {
        // Arrange
        const sut = settle;

        // Act
        const { dirs, error, result, gitExit } = await sut(
          'hook-octopus-pick-pick',
          octopusThenTwoPicks,
          {
            subject: 'q',
            action: 'echo w > w && git add w',
          },
        );

        // Assert
        expect(error).toBeUndefined();
        expect(result?.kind).toBe('rebased');
        expect(gitExit).toBe(0);
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-tree', '--name-only', '-r', 'HEAD')).toContain('w');
      });
    });

    describe('When the commit before an octopus stages a change', () => {
      it('Then both fail the octopus as git does and keep the change staged', async () => {
        // Arrange
        const sut = settle;

        // Act
        const { dirs, error, result, gitExit } = await sut('hook-before-octopus', octopus, {
          subject: 'p',
          action: 'echo z > z && git add z',
        });

        // Assert
        expect(error).toBeUndefined();
        expect(result?.kind).toBe('conflict');
        expect(gitExit).not.toBe(0);
        expect(readGit(dirs.ours, 'MERGE_HEAD')).toBeUndefined();
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        expect(git(dirs.ours, 'ls-files', '--stage')).toBe(git(dirs.theirs, 'ls-files', '--stage'));
      });
    });
  },
);

const BINARY_A = 'a\0\n';
const BINARY_B = 'b\0\n';

const makeExecutable = (dir: string, file: string): void => {
  chmodSync(path.join(dir, file), 0o755);
  dated(dir, 'update-index', '--chmod=+x', file);
  dated(dir, 'commit', '-q', '-m', `chmod ${file}`);
};

const startModeOnlyHistory = (dir: string, attributes: string | undefined): void => {
  commitFile(dir, 'base');
  if (attributes !== undefined) {
    commitFile(dir, '.gitattributes', `${attributes}\n`);
    dated(dir, 'config', 'merge.custom.driver', MARKING_DRIVER);
  }
  commitFile(dir, 'f', BINARY_A);
};

/** Each side changes `f` one way: the content, or the mode alone. */
type Change = 'content' | 'mode';

const changeF = (dir: string, change: Change): void => {
  if (change === 'mode') {
    makeExecutable(dir, 'f');
    return;
  }
  commitFile(dir, 'f', BINARY_B);
};

interface ModeOnlyRow {
  readonly label: string;
  readonly via: 'a pick' | 'a merge line';
  readonly onMain: Change;
  readonly attributes?: string;
}

/** `main` changes `f` one way; the topic's pick, or the side its merge line recreates, the other way. */
const modeOnlyShape =
  ({ via, onMain, attributes }: ModeOnlyRow): Shape =>
  (dir) => {
    const topicChange: Change = onMain === 'mode' ? 'content' : 'mode';
    startModeOnlyHistory(dir, attributes);
    dated(dir, 'checkout', '-q', '-b', 'topic');
    if (via === 'a pick') {
      changeF(dir, topicChange);
    } else {
      dated(dir, 'checkout', '-q', '-b', 'side');
      changeF(dir, topicChange);
      dated(dir, 'checkout', '-q', 'topic');
      commitFile(dir, 'p');
      dated(dir, 'merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'side' into topic");
    }
    dated(dir, 'checkout', '-q', 'main');
    changeF(dir, onMain);
    dated(dir, 'checkout', '-q', 'topic');
  };

/** The tree entry, the bytes and the exec bit the work tree holds for `f`, and whether the driver ran. */
const workFile = (dir: string) => ({
  entry: git(dir, 'ls-tree', 'HEAD', '--', 'f'),
  bytes: readFileSync(path.join(dir, 'f'), 'latin1'),
  executable: (statSync(path.join(dir, 'f')).mode & 0o100) !== 0,
  driverRan: existsSync(path.join(dir, 'ran.txt')),
});

describe.skipIf(!GIT_AVAILABLE)(
  'rebase --rebase-merges interop — a side that changes the mode only',
  () => {
    describe.each([
      ...(['a pick', 'a merge line'] as const).flatMap((via) =>
        (['mode', 'content'] as const).map((onMain) => ({
          label: `${via}, main changing the ${onMain}`,
          via,
          onMain,
        })),
      ),
      {
        label: 'a pick under a driver, main changing the mode',
        via: 'a pick',
        onMain: 'mode',
        attributes: 'f merge=custom',
      },
    ] satisfies ReadonlyArray<ModeOnlyRow>)('Given $label', (row: ModeOnlyRow) => {
      describe('When both tools rebase the topic onto main', () => {
        it('Then both commit the new content as an executable and run no driver', async () => {
          // Arrange
          const dirs = setUp(
            `mode-only-${row.via.replaceAll(' ', '-')}-${row.onMain}-${row.attributes === undefined ? 'plain' : 'driver'}`,
            modeOnlyShape(row),
          );
          const sut = rebaseBoth;

          // Act
          const result = await sut(dirs, ['-r'], { upstream: 'main', rebaseMerges: true });

          // Assert
          expect(result.kind).toBe('rebased');
          expect(workFile(dirs.theirs)).toMatchObject({
            entry: expect.stringMatching(/^100755 /),
            bytes: BINARY_B,
            driverRan: false,
          });
          expect(workFile(dirs.ours)).toEqual(workFile(dirs.theirs));
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        });
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'Given a rebase git stopped after a label that is not UTF-8',
  () => {
    const RAW_LABEL = `"$(printf 'caf\\351')"`;

    /** Two topic commits that each conflict with main, stopped by git on the first. */
    const stopped = (dir: string): void => {
      dated(dir, 'refs', 'migrate', '--ref-format=reftable');
      commitFile(dir, 'f', 'base\n');
      dated(dir, 'checkout', '-q', '-b', 'topic');
      commitFile(dir, 'f', 'one\n');
      commitFile(dir, 'f', 'two\n');
      dated(dir, 'checkout', '-q', 'main');
      commitFile(dir, 'f', 'main\n');
      dated(dir, 'checkout', '-q', 'topic');
      const editor = path.join(dir, '.git', 'editor.sh');
      const label = `printf 'label %s\\n' ${RAW_LABEL}`;
      writeFileSync(editor, `todo=$(cat "$1")\n{ ${label}; printf '%s\\n' "$todo"; } > "$1"\n`);
      tryRunGitWithExit(['-C', dir, 'rebase', '-i', 'main'], {
        env: { ...DATED_ENV, GIT_SEQUENCE_EDITOR: `sh "${editor}"` },
      });
      writeFileSync(path.join(dir, 'f'), 'resolved\n');
      dated(dir, 'add', 'f');
    };

    const bytesOf = (dir: string, name: string): string =>
      readFileSync(path.join(dir, '.git/rebase-merge', name), 'latin1');

    describe('When git and tsgit each continue to the next stop', () => {
      it('Then refs-to-delete and done hold the bytes git writes', async () => {
        // Arrange
        const dirs = setUp('raw-label', stopped);
        const repo = await openRepository({ cwd: dirs.ours });
        const sut = rebaseContinue;

        // Act
        tryRunGitWithExit(['-C', dirs.theirs, 'rebase', '--continue'], { env: DATED_ENV });
        const result = await sut(repo.ctx);
        await repo.dispose();

        // Assert
        expect(result.kind).toBe('conflict');
        expect(bytesOf(dirs.theirs, 'refs-to-delete')).toBe('refs/rewritten/caf\xe9\n');
        expect(bytesOf(dirs.ours, 'refs-to-delete')).toBe(bytesOf(dirs.theirs, 'refs-to-delete'));
        expect(bytesOf(dirs.ours, 'done')).toBe(bytesOf(dirs.theirs, 'done'));
      });
    });
  },
);
