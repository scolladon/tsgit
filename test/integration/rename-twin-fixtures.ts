/**
 * A rename on one side met by a change of the same paths on the other, as canonical git builds it,
 * in two directories: git runs a command that merges in the first, tsgit in the second. Each case
 * runs both ways round, so neither tool can favour the side that renames.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { type OpenNodeRepositoryOptions, openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport } from './http-backend-transport.js';
import { git, type PeerPair, tryRunGitWithExit } from './interop-helpers.js';
import { IDENTITY_CONFIG, POSIX, stashTheSide, twinState } from './merge-twin-fixtures.js';
import {
  buildHistory,
  type CommitSpec,
  EPOCH,
  type Files,
  type HistorySpec,
  looseObjects,
  MERGE_ENV,
  newObjects,
  type SpecialEntry,
} from './virtual-base-fixtures.js';

/** Eight lines of one file, some of them edited, so a rename stays similar enough to detect. */
export const lines = (edits: Readonly<Record<number, string>> = {}, word = 'line'): string =>
  Array.from({ length: 8 }, (_, i) => `${edits[i + 1] ?? `${word} ${i + 1}`}\n`).join('');

export const link = (target: string): SpecialEntry => ({ mode: '120000', content: target });
export const exec = (content: string): SpecialEntry => ({ mode: '100755', content });
export const gitlink = (digit: string): SpecialEntry => ({
  mode: '160000',
  content: digit.repeat(40),
});

/** What the base holds, what the side that renames holds, and what the other side holds. */
export interface RenameCase {
  readonly title: string;
  readonly base: Files;
  readonly renaming: Files;
  readonly other: Files;
  readonly exitCode: 0 | 1;
  /** Stages `git merge` leaves per path when ours renames, as `stagesAt` reads them. */
  readonly stages: Readonly<Record<string, string>>;
  readonly config?: HistorySpec['config'];
  /** `-X` values. */
  readonly options?: ReadonlyArray<string>;
}

export interface RenameRow extends Omit<RenameCase, 'renaming' | 'other'> {
  readonly who: 'we rename' | 'they rename';
  readonly ours: Files;
  readonly theirs: Files;
}

const isPosixOnly = ({ base, renaming, other }: RenameCase): boolean =>
  [base, renaming, other]
    .flatMap((files) => Object.values(files))
    .some((entry) => typeof entry === 'object' && 'mode' in entry && entry.mode !== '160000');

const OTHER_SIDE: Readonly<Record<string, string>> = { HEAD: 'side', side: 'HEAD', 2: '3', 3: '2' };

const otherSide = (token: string): string => OTHER_SIDE[token] ?? token;

/** The stages once theirs renames: the labels and stages 2 and 3 trade places. */
const mirrored = (stages: RenameCase['stages']): RenameCase['stages'] =>
  Object.fromEntries(
    Object.entries(stages).map(([name, held]) => [
      name.replace(/(?<=~)(HEAD|side)/g, otherSide),
      [...held].map(otherSide).sort().join(''),
    ]),
  );

/** Each case twice, once per side that renames; links and modes need a POSIX disk. */
export const bothWays = (cases: ReadonlyArray<RenameCase>): ReadonlyArray<RenameRow> =>
  cases
    .filter((row) => POSIX || !isPosixOnly(row))
    .flatMap(({ renaming, other, ...shared }) => [
      { ...shared, who: 'we rename', ours: renaming, theirs: other },
      {
        ...shared,
        who: 'they rename',
        ours: other,
        theirs: renaming,
        stages: mirrored(shared.stages),
      },
    ]);

/** The rows as `describe.each` titles them; `%s` prints a title whole where `$title` cuts it. */
export const titled = (cases: ReadonlyArray<RenameCase>) =>
  bothWays(cases).map((row) => [row.title, row.who, row] as const);

const REST: Files = { keep: 'keep\n', 'z/keep': 'z keep\n' };

const commit = (name: string, parents: ReadonlyArray<string>, files: Files): CommitSpec => ({
  name,
  parents,
  at: EPOCH + 1,
  files: { ...REST, ...files },
});

type Build = (row: RenameRow) => HistorySpec;

const forked: Build = ({ base, ours, theirs, config = [] }) => ({
  commits: [
    commit('base', [], base),
    commit('main', ['base'], ours),
    commit('side', ['base'], theirs),
  ],
  branches: { main: 'main', side: 'side' },
  config: [...IDENTITY_CONFIG, ...config],
});

/** The commit to revert holds the base; its parent holds their side. */
const reverted: Build = (row) => ({
  ...forked(row),
  commits: [
    commit('side', [], row.theirs),
    commit('base', ['side'], row.base),
    commit('main', ['base'], row.ours),
  ],
});

const stashed: Build = (row) => ({ ...forked(row), prepare: stashTheSide });

/** `topic` merges `main`'s files with `side`'s; rebased over `onto`, the merge runs again. */
const recreated: Build = ({ base, ours, theirs, config = [] }) => ({
  commits: [
    commit('base', [], base),
    commit('onto', ['base'], { ...base, onto: 'onto\n' }),
    commit('one', ['base'], ours),
    commit('two', ['base'], theirs),
    commit('topic', ['one', 'two'], { resolved: 'resolved\n' }),
  ],
  branches: { main: 'topic', onto: 'onto' },
  config: [...IDENTITY_CONFIG, ...config],
});

/** `main` and `side` merge each other's parent, so git first merges the two into a virtual base. */
const crossed: Build = ({ base, ours, theirs, config = [] }) => ({
  commits: [
    commit('base', [], base),
    commit('one', ['base'], ours),
    commit('two', ['base'], theirs),
    { name: 'main', parents: ['one', 'two'], at: EPOCH + 2, files: { sameTreeAs: 'one' } },
    { name: 'side', parents: ['two', 'one'], at: EPOCH + 2, files: { sameTreeAs: 'two' } },
  ],
  branches: { main: 'main', side: 'side' },
  config: [...IDENTITY_CONFIG, ...config],
});

/** A command whose merge takes `main` as ours and `side` as theirs. */
export interface Consumer {
  readonly command: string;
  readonly build: Build;
  readonly checkout: 'main' | 'side';
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository, row: RenameRow) => Promise<{ readonly kind: string }>;
  /** What tsgit opens its copy with, beside the directory. */
  readonly open?: (dir: string) => OpenNodeRepositoryOptions;
}

export const MERGE: Consumer = {
  command: 'merge',
  build: forked,
  checkout: 'main',
  git: ['merge', '--no-edit', 'side'],
  run: (repo, { options = [] }) => repo.merge.run({ rev: 'side', strategyOptions: options }),
};

/** The inner merge meets the case; its tree is one of the objects the run writes. */
export const OVER_A_VIRTUAL_BASE: Consumer = {
  ...MERGE,
  command: 'merge, over a virtual base',
  build: crossed,
};

/** Every other command that merges trees. */
export const REPLAYS: ReadonlyArray<Consumer> = [
  {
    command: 'cherry-pick',
    build: forked,
    checkout: 'main',
    git: ['cherry-pick', 'side'],
    run: (repo) => repo.cherryPick.run({ commits: ['side'] }),
  },
  {
    command: 'revert',
    build: reverted,
    checkout: 'main',
    git: ['revert', '--no-edit', 'main~1'],
    run: (repo) => repo.revert.run({ commits: ['main~1'] }),
  },
  {
    command: 'rebase',
    build: forked,
    checkout: 'side',
    git: ['rebase', 'main'],
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
  {
    command: 'rebase -r, at a pick',
    build: forked,
    checkout: 'side',
    git: ['rebase', '-r', 'main'],
    run: (repo) => repo.rebase.run({ upstream: 'main', rebaseMerges: true }),
  },
  {
    command: 'rebase -r, at a merge',
    build: recreated,
    checkout: 'main',
    git: ['rebase', '-r', 'onto'],
    run: (repo) => repo.rebase.run({ upstream: 'onto', rebaseMerges: true }),
  },
  {
    command: 'stash apply',
    build: stashed,
    checkout: 'main',
    git: ['stash', 'apply'],
    run: (repo) => repo.stash.apply({}),
  },
  {
    command: 'stash pop',
    build: stashed,
    checkout: 'main',
    git: ['stash', 'pop'],
    run: (repo) => repo.stash.pop({}),
  },
];

const PULLED = 'pulled.git';
const PULLED_URL = `https://example.com/${PULLED}`;

const PULL_CONFIG = [
  ['remote.origin.url', PULLED_URL],
  ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
  ['branch.main.remote', 'origin'],
  ['branch.main.merge', 'refs/heads/side'],
  ['branch.side.remote', 'origin'],
  ['branch.side.merge', 'refs/heads/main'],
] as const;

/** Both branches in a bare copy under `.git`, as the remote both tools reach. */
const pulled: Build = ({ config = [], ...row }) => ({
  ...forked({ ...row, config: [...PULL_CONFIG, ...config] }),
  prepare: (dir) => {
    git(dir, 'clone', '-q', '--bare', '.', path.join('.git', PULLED));
  },
});

/** git reads the remote from disk and tsgit through `git http-backend`, under one configured URL. */
const PULL = {
  build: pulled,
  git: ['-c', `url..git/${PULLED}.insteadOf=${PULLED_URL}`, 'pull'],
  open: (dir: string): OpenNodeRepositoryOptions => ({
    transport: backendTransport(path.join(dir, '.git')),
    config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] },
  }),
} as const;

const integrated = (result: Awaited<ReturnType<Repository['pull']>>) =>
  result.integration === 'merge' ? result.merge : result.rebase;

/** A pull that merges, and one that rebases; each fetches the other branch first. */
export const PULLS: ReadonlyArray<Consumer> = [
  {
    ...PULL,
    command: 'pull',
    checkout: 'main',
    git: [...PULL.git, '--no-rebase', '--no-edit'],
    run: (repo) => repo.pull({ rebase: false }).then(integrated),
  },
  {
    ...PULL,
    command: 'pull --rebase',
    checkout: 'side',
    git: [...PULL.git, '--rebase'],
    run: (repo) => repo.pull({ rebase: true }).then(integrated),
  },
];

/** The stages the index holds for exactly these names, `''` for one it lacks. */
export const stagesAt = (
  dir: string,
  names: ReadonlyArray<string>,
): Readonly<Record<string, string>> => {
  const held = git(dir, 'ls-files', '--format=%(stage) %(path)').split('\n');
  const stagesOfOne = (name: string): string =>
    held.flatMap((line) => (line.slice(2) === name ? [line.slice(0, 1)] : [])).join('');
  return Object.fromEntries(names.map((name) => [name, stagesOfOne(name)]));
};

const STOP_FILES = [
  'MERGE_HEAD',
  'MERGE_MODE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'sequencer/todo',
  'rebase-merge/done',
  'rebase-merge/git-rebase-todo',
  'rebase-merge/message',
  'rebase-merge/stopped-sha',
];

const gitFile = (dir: string, name: string): string | undefined => {
  const at = path.join(dir, '.git', name);
  return existsSync(at) ? readFileSync(at, 'utf8') : undefined;
};

/** What the command left: HEAD, stages, files, message, `AUTO_MERGE`, stash list and state files. */
export const stopState = (dir: string) => ({
  ...twinState(dir),
  stash: git(dir, 'stash', 'list'),
  state: Object.fromEntries(STOP_FILES.map((name) => [name, gitFile(dir, name)])),
});

/** `stopState` after a pull; a merge message names the remote, which each tool reaches its own way. */
export const pullState = (dir: string) => {
  const { message, ...rest } = stopState(dir);
  const named = message?.replace(/ of (?:https:\/\/example\.com|\.git)\/pulled\n/, ' of pulled\n');
  return { ...rest, message: named };
};

export interface ConsumerRuns {
  readonly exitCode: number;
  readonly stderr: string;
  /** tsgit's result kind, or the data of its refusal. */
  readonly outcome: string | TsgitError['data'];
  /** The objects each run wrote. */
  readonly written: { readonly peer: ReadonlyArray<string>; readonly ours: ReadonlyArray<string> };
}

const refusalOf = (error: unknown): TsgitError['data'] => {
  if (error instanceof TsgitError) return error.data;
  throw error;
};

/** tsgit under the clock git's environment pins, so the commits both write carry one date. */
const runTsgit = async (
  dir: string,
  consumer: Consumer,
  row: RenameRow,
): Promise<ConsumerRuns['outcome']> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ ...consumer.open?.(dir), cwd: dir });
  try {
    return await consumer.run(repo, row).then(({ kind }) => kind, refusalOf);
  } finally {
    await repo.dispose();
    vi.useRealTimers();
  }
};

/** A change made in both work trees before the merge. */
export interface Local {
  readonly state: string;
  readonly given: RenameCase;
  readonly who: RenameRow['who'];
  readonly change: (dir: string) => void;
  /** git's refusal; absent when git stops on the conflict and leaves the change alone. */
  readonly refuses?: {
    readonly localChanges: ReadonlyArray<string>;
    readonly untracked: ReadonlyArray<string>;
  };
}

export const put =
  (name: string, text = 'mine\n') =>
  (dir: string): void => {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  };
export const untracked = (...names: ReadonlyArray<string>) => ({
  localChanges: [],
  untracked: names,
});
export const edited = (...names: ReadonlyArray<string>) => ({ localChanges: names, untracked: [] });

/** Builds the row in both directories, changes each work tree with `prepare`, and runs the command. */
export const runBoth = async (
  pair: PeerPair,
  consumer: Consumer,
  row: RenameRow,
  prepare: (dir: string) => void = () => undefined,
): Promise<ConsumerRuns> => {
  await buildHistory(pair, consumer.build(row), consumer.checkout);
  const { peer, ours } = pair;
  for (const dir of [peer, ours]) prepare(dir);
  const before = looseObjects(peer);
  const options = (row.options ?? []).flatMap((option) => ['-X', option]);
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, ...consumer.git, ...options], {
    env: MERGE_ENV,
  });
  const outcome = await runTsgit(ours, consumer, row);
  const written = { peer: newObjects(peer, before), ours: newObjects(ours, before) };
  return { exitCode, stderr, outcome, written };
};

/** An ignored file inside `name`; git removes it when a write needs the path, and leaves it otherwise. */
export const ignoredInside =
  (name: string) =>
  (dir: string): void => {
    put(path.join(name, 'secret'))(dir);
    put('.git/info/exclude', 'secret\n')(dir);
  };

/** What a work tree holds at a directory a write needs, the same in both directories. */
export interface Occupant {
  readonly label: string;
  readonly change: (dir: string) => void;
  /** The occupant holds an untracked file, so the pre-flight refuses. */
  readonly untracked: boolean;
  /** The repo-relative path of the ignored file a row checks after the run; absent when none. */
  readonly ignored?: string;
}

export const occupantsAt = (name: string): ReadonlyArray<Occupant> => [
  { label: 'nothing', change: () => undefined, untracked: false },
  {
    label: 'an ignored file',
    change: ignoredInside(name),
    untracked: false,
    ignored: `${name}/secret`,
  },
  {
    label: 'a nested ignored file',
    change: (dir) => {
      put(`${name}/d/secret`)(dir);
      put('.git/info/exclude', 'secret\n')(dir);
    },
    untracked: false,
    ignored: `${name}/d/secret`,
  },
  {
    label: 'an ignored directory',
    change: (dir) => {
      put(`${name}/build/x`)(dir);
      put('.git/info/exclude', 'build/\n')(dir);
    },
    untracked: false,
    ignored: `${name}/build/x`,
  },
  {
    label: 'an empty directory',
    change: (dir) => mkdirSync(path.join(dir, name), { recursive: true }),
    untracked: false,
  },
  { label: 'an untracked file', change: put(`${name}/u`), untracked: true },
  {
    label: 'an untracked and an ignored file',
    change: (dir) => {
      put(`${name}/u`)(dir);
      ignoredInside(name)(dir);
    },
    untracked: true,
    ignored: `${name}/secret`,
  },
];

/** Every consumer the twin harness lists. */
export const CONSUMERS: ReadonlyArray<Consumer> = [
  MERGE,
  OVER_A_VIRTUAL_BASE,
  ...REPLAYS,
  ...PULLS,
];

/** The side whose checked-out commit lacks the renamed path: a directory can stand there. */
export const whoFor = (consumer: Consumer): RenameRow['who'] =>
  consumer.checkout === 'side' ? 'they rename' : 'we rename';

export const stateFor = (consumer: Consumer): ((dir: string) => ReturnType<typeof stopState>) =>
  consumer.open === undefined ? stopState : pullState;

const listed = (commands: ReadonlyArray<Consumer>, command: string): Consumer => {
  const found = commands.find((consumer) => consumer.command === command);
  if (found === undefined) throw new Error(`no consumer runs ${command}`);
  return found;
};

/** git runs its generated todo unchanged; `forked` puts one commit, `side`, above `base`. */
export const REBASE_INTERACTIVE: Consumer = {
  ...listed(REPLAYS, 'rebase'),
  command: 'rebase -i',
  git: ['-c', 'sequence.editor=true', 'rebase', '-i', 'main'],
  run: (repo) =>
    repo.rebase.run({ upstream: 'main', interactive: [{ action: 'pick', oid: 'side' }] }),
};

const pullRebase = listed(PULLS, 'pull --rebase');

export const PULL_REBASE_MERGES: Consumer = {
  ...pullRebase,
  command: 'pull --rebase=merges',
  git: [...pullRebase.git.slice(0, -1), '--rebase=merges'],
  run: (repo) => repo.pull({ rebase: 'merges' }).then(integrated),
};
