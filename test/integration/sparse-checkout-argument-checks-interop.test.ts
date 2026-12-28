/**
 * Cross-tool interop — the sparse-checkout verbs and the commands that read the pattern file.
 * One seed is built once by real git and copied for each twin; both copies are put in the same
 * state, then git drives one and tsgit the other, and the two end states are compared whole.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         sparse-checkout refuses, reads and writes what git does, and an absent pattern file removes nothing
 *   interopSurface: sparseCheckout, sparseCheckoutFile
 */
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TsgitError, type TsgitErrorData } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import {
  diskOf,
  gitIn,
  peerRootOf,
  servePeer,
  tryGitIn,
} from './skip-worktree-uptodate-fixtures.js';

const GIT_DIRECTORY = '.git';
const PATTERN_FILE = 'info/sparse-checkout';
const SETTLE_AGE_MS = 10_000;
const TWIN_TIMEOUT_MS = 60_000;
const FATAL_EXIT = 128;
const TRACKED = ['d/x', 'd/y', 'd/deep/k', 'e/z', 'top'] as const;
const SHAPE_TRACKED = ['a/m/f', 'a/n/f', 'a/q', 'b/c/f'] as const;
const SHAPE_IGNORED_DIRECTORIES = ['d', 'a', 'a/m', 'b', 'e', 'z'] as const;
const BRACKET_DIRECTORY = 'b[1]';
const BRACKET_FILE = `${BRACKET_DIRECTORY}/f`;
const STORED_BITS = ['-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-s', '-t'];

type Step = (repo: string) => Promise<void>;
type Branch = 'main' | 'up' | 'o';

interface TwinRow {
  readonly label: string;
  /** The branch checked out before the state is made; `main` when absent. */
  readonly start?: Branch;
  /** Made by real git in both copies, once their index is settled. */
  readonly states: ReadonlyArray<Step>;
  /** Run in turn on the git copy, up to the first that exits non-zero. */
  readonly git: ReadonlyArray<ReadonlyArray<string>>;
  readonly tsgit: (repo: Repository) => Promise<unknown>;
  /** tsgit reaches the bare peer of its copy over HTTP. */
  readonly served?: true;
  readonly posixOnly?: true;
}

interface TwinState {
  readonly config: string | null;
  readonly worktreeConfig: string;
  readonly patterns: string | null;
  readonly disk: Readonly<Record<string, string>>;
  readonly bits: string;
  readonly locked: boolean;
  readonly headTree: string;
}

interface GitRun {
  readonly gitExit: number;
  /** What the last command run printed. */
  readonly gitStdout: string;
}

interface TsgitRun {
  /** What the row's call resolved to; `undefined` when it was refused. */
  readonly answer: unknown;
  readonly refusal: TsgitErrorData | undefined;
}

interface TwinOutcome extends GitRun, TsgitRun {
  readonly gitState: TwinState;
  readonly tsgitState: TwinState;
}

const write = async (repo: string, name: string, body: string): Promise<void> => {
  await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
  await writeFile(path.join(repo, name), body);
};

const commitAll = (repo: string, message: string): void => {
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', message]);
};

const commitOnBranch = async (
  repo: string,
  branch: string,
  names: ReadonlyArray<string>,
): Promise<void> => {
  gitIn(repo, ['checkout', '-q', '-b', branch, 'main']);
  for (const name of names) await write(repo, name, `${branch}\n`);
  commitAll(repo, branch);
  gitIn(repo, ['checkout', '-q', 'main']);
};

interface SeedContent {
  /** Tracked on every branch beside the common files. */
  readonly tracked?: ReadonlyArray<string>;
  /** Edited by `ff` beside `top`. */
  readonly editedAhead?: ReadonlyArray<string>;
}

/** main has two commits; `ff` is one ahead (top), `up` one ahead (d/y), `o` stands at main. */
const buildSeed = async (
  repo: string,
  { tracked = [], editedAhead = [] }: SeedContent,
): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
  gitIn(repo, ['config', 'commit.gpgsign', 'false']);
  await write(repo, '.gitignore', '*.log\n');
  for (const name of [...TRACKED, ...tracked]) await write(repo, name, `${name}\n`);
  commitAll(repo, 'base');
  await write(repo, 'd/deep/k', 'second\n');
  commitAll(repo, 'second');
  await commitOnBranch(repo, 'ff', ['top', ...editedAhead]);
  await commitOnBranch(repo, 'up', ['d/y']);
  gitIn(repo, ['branch', 'o']);
  await write(repo, 'e/keep.log', 'ignored\n');
};

const workFilesOf = async (repo: string): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(repo, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => path.relative(repo, file).split(path.sep)[0] !== GIT_DIRECTORY);
};

/** Every work file older than the refreshed index, so no entry is racy. */
const settle: Step = async (repo) => {
  const past = new Date(Date.now() - SETTLE_AGE_MS);
  for (const file of await workFilesOf(repo)) await utimes(file, past, past);
  gitIn(repo, ['update-index', '-q', '--refresh']);
  const now = new Date();
  await utimes(path.join(repo, GIT_DIRECTORY, 'index'), now, now);
};

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

const gitFile = async (repo: string, name: string): Promise<string | null> => {
  try {
    return await readFile(path.join(repo, GIT_DIRECTORY, name), 'latin1');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

const isLocked = async (repo: string): Promise<boolean> => {
  try {
    await access(path.join(repo, GIT_DIRECTORY, 'index.lock'));
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
};

/** HEAD by its tree: the id of a commit a row makes depends on the clock. */
const stateOf = async (repo: string): Promise<TwinState> => ({
  config: await gitFile(repo, 'config.worktree'),
  worktreeConfig: tryGitIn(repo, ['config', '--get', 'extensions.worktreeConfig']).stdout,
  patterns: await gitFile(repo, PATTERN_FILE),
  disk: await diskOf(repo),
  bits: tryGitIn(repo, STORED_BITS).stdout,
  locked: await isLocked(repo),
  headTree: tryGitIn(repo, ['rev-parse', 'HEAD^{tree}']).stdout,
});

const runGitSteps = (repo: string, commands: TwinRow['git']): GitRun => {
  let last: GitRun = { gitExit: 0, gitStdout: '' };
  for (const args of commands) {
    const { exitCode, stdout } = tryGitIn(repo, args);
    last = { gitExit: exitCode, gitStdout: stdout };
    if (exitCode !== 0) return last;
  }
  return last;
};

/** The peer has no real host: its name resolves to this machine, which the transport guard must allow. */
const servedOptions = (repo: string) => ({
  transport: backendTransport(peerRootOf(repo)),
  config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] },
});

const openTwin = (repo: string, served: boolean): Promise<Repository> =>
  openRepository({ cwd: repo, ...(served ? servedOptions(repo) : {}) });

const runTsgit = async (repo: string, row: TwinRow): Promise<TsgitRun> => {
  const opened = await openTwin(repo, row.served === true);
  try {
    return { answer: await row.tsgit(opened), refusal: undefined };
  } catch (error) {
    if (error instanceof TsgitError) return { answer: undefined, refusal: error.data };
    throw error;
  } finally {
    await opened.dispose();
  }
};

interface TwinRunner {
  readonly run: (row: TwinRow) => Promise<TwinOutcome>;
  readonly dispose: () => Promise<void>;
}

const createTwinRunner = async (content: SeedContent = {}): Promise<TwinRunner> => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-sparse-arguments-')));
  const seed = path.join(root, 'seed');
  await buildSeed(seed, content);
  let counter = 0;
  const makeTwin = async (name: string, row: TwinRow): Promise<string> => {
    const repo = path.join(root, name);
    await cp(seed, repo, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    if (row.start !== undefined) gitIn(repo, ['checkout', '-q', row.start]);
    await settle(repo);
    for (const step of row.states) await step(repo);
    return repo;
  };
  return {
    run: async (row) => {
      counter += 1;
      const gitRepo = await makeTwin(`git-${counter}`, row);
      const tsgitRepo = await makeTwin(`tsgit-${counter}`, row);
      const gitRun = runGitSteps(gitRepo, row.git);
      if (row.served === true) servePeer(tsgitRepo);
      const tsgitRun = await runTsgit(tsgitRepo, row);
      return {
        ...gitRun,
        ...tsgitRun,
        gitState: await stateOf(gitRepo),
        tsgitState: await stateOf(tsgitRepo),
      };
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
};

const git =
  (...args: ReadonlyArray<string>): Step =>
  async (repo) => {
    gitIn(repo, args);
  };

const edit =
  (name: string): Step =>
  (repo) =>
    write(repo, name, 'local\n');

/** git records the mode before it checks the arguments, so a refused `set` leaves sparse on and no file. */
const setRefusedWithNoPatternFile: Step = async (repo) => {
  const { exitCode } = tryGitIn(repo, ['sparse-checkout', 'set', '--cone', 'top']);
  if (exitCode !== FATAL_EXIT) throw new Error(`git accepted a file as a directory: ${exitCode}`);
};

const patternFileOf =
  (text: string): Step =>
  (repo) =>
    writeFile(path.join(repo, GIT_DIRECTORY, PATTERN_FILE), text);

const patternFileDeleted: Step = (repo) => rm(path.join(repo, GIT_DIRECTORY, PATTERN_FILE));

const remotePeer: Step = async (repo) => {
  const peer = path.join(peerRootOf(repo), 'peer.git');
  runGit(['clone', '-q', '--bare', repo, peer]);
  gitIn(repo, ['remote', 'add', 'o', peer]);
  gitIn(repo, ['config', 'pull.rebase', 'false']);
};

const ABSENT = [setRefusedWithNoPatternFile];
const DELETED_CONE = [git('sparse-checkout', 'set', '--cone', 'd'), patternFileDeleted];
const DELETED_PATTERNS = [git('sparse-checkout', 'set', '--no-cone', '/d/'), patternFileDeleted];

/**
 * Every command that reads the pattern file, from the state `states` makes. `edited` is a file that
 * state keeps in the work tree.
 */
const consumerRows = (states: ReadonlyArray<Step>, edited: string): ReadonlyArray<TwinRow> => [
  {
    label: 'checkout of a branch ahead',
    states,
    git: [['checkout', '-q', 'ff']],
    tsgit: (repo) => repo.checkout({ rev: 'ff' }),
  },
  {
    label: 'reset --hard',
    states,
    git: [['reset', '-q', '--hard', 'HEAD']],
    tsgit: (repo) => repo.reset({ mode: 'hard', rev: 'HEAD' }),
  },
  {
    label: 'reset --mixed',
    states,
    git: [['reset', '-q', '--mixed', 'HEAD']],
    tsgit: (repo) => repo.reset({ mode: 'mixed', rev: 'HEAD' }),
  },
  {
    label: 'a fast-forward merge',
    states,
    git: [['merge', '-q', 'ff']],
    tsgit: (repo) => repo.merge.run({ rev: 'ff' }),
  },
  {
    label: 'a three-way merge',
    start: 'up',
    states,
    git: [['merge', '-q', '--no-edit', 'ff']],
    tsgit: (repo) => repo.merge.run({ rev: 'ff' }),
  },
  {
    label: 'an octopus merge',
    states,
    git: [['merge', '-q', '--no-edit', 'ff', 'up']],
    tsgit: (repo) => repo.merge.run({ rev: ['ff', 'up'] }),
  },
  {
    label: 'cherry-pick',
    states,
    git: [['cherry-pick', 'ff']],
    tsgit: (repo) => repo.cherryPick.run({ commits: ['ff'] }),
  },
  {
    label: 'revert',
    states,
    git: [['revert', '--no-edit', 'HEAD']],
    tsgit: (repo) => repo.revert.run({ commits: ['HEAD'] }),
  },
  {
    label: 'rebase',
    start: 'up',
    states,
    git: [['rebase', '-q', 'ff']],
    tsgit: (repo) => repo.rebase.run({ upstream: 'ff' }),
  },
  {
    label: 'stash push, then stash pop',
    states: [...states, edit(edited)],
    git: [
      ['stash', 'push', '-q'],
      ['stash', 'pop', '-q'],
    ],
    tsgit: async (repo) => {
      await repo.stash.push({});
      await repo.stash.pop({});
    },
  },
  {
    label: 'add of an edited file',
    states: [...states, edit(edited)],
    git: [['add', edited]],
    tsgit: (repo) => repo.add([edited]),
  },
  {
    label: 'a fast-forward pull',
    states: [...states, remotePeer],
    git: [['pull', '-q', 'o', 'ff']],
    tsgit: (repo) => repo.pull({ remote: 'o', ref: 'ff' }),
    served: true,
    posixOnly: true,
  },
];

const REAPPLY = {
  label: 'reapply',
  git: [['sparse-checkout', 'reapply']],
  tsgit: (repo: Repository) => repo.sparseCheckout.reapply(),
};

const ABSENT_ROWS: ReadonlyArray<TwinRow> = [
  ...consumerRows(ABSENT, 'e/z'),
  { ...REAPPLY, states: ABSENT },
];

const BRACKET_CONE = [git('sparse-checkout', 'set', '--cone', '--skip-checks', BRACKET_DIRECTORY)];

const BRACKET_ROWS: ReadonlyArray<TwinRow> = [
  { ...REAPPLY, states: BRACKET_CONE },
  ...consumerRows(BRACKET_CONE, BRACKET_FILE),
];

const sameCommitRows = (states: ReadonlyArray<Step>): ReadonlyArray<TwinRow> => [
  {
    label: 'checkout of a branch at the same commit',
    states,
    git: [['checkout', '-q', 'o']],
    tsgit: (repo) => repo.checkout({ rev: 'o' }),
  },
  {
    label: 'reset --hard',
    states,
    git: [['reset', '-q', '--hard', 'HEAD']],
    tsgit: (repo) => repo.reset({ mode: 'hard', rev: 'HEAD' }),
  },
];

const EMPTY_FILE_ROWS = sameCommitRows([
  git('sparse-checkout', 'set', '--cone', 'd'),
  patternFileOf(''),
]);

const VERB_ROWS: ReadonlyArray<TwinRow> = [
  { ...REAPPLY, label: 'reapply in non-cone mode', states: DELETED_PATTERNS },
  {
    label: 'set b in cone mode',
    states: DELETED_CONE,
    git: [['sparse-checkout', 'set', '--end-of-options', 'b']],
    tsgit: (repo) => repo.sparseCheckout.set({ patterns: ['b'] }),
  },
  {
    label: 'set b in non-cone mode',
    states: DELETED_PATTERNS,
    git: [['sparse-checkout', 'set', '--end-of-options', 'b']],
    tsgit: (repo) => repo.sparseCheckout.set({ patterns: ['b'] }),
  },
];

interface ConeOrder {
  readonly label: string;
  readonly directories: ReadonlyArray<string>;
  readonly ignoreCase?: boolean;
}

/** Two names whose order by UTF-16 unit is the reverse of their order by byte. */
const ABOVE_PLANE_ZERO = String.fromCodePoint(0x1f600);
const FULL_WIDTH_TILDE = String.fromCodePoint(0xff5e);
const BYTE_ORDER_NAMES = [ABOVE_PLANE_ZERO, FULL_WIDTH_TILDE];

const CONE_ORDERS: ReadonlyArray<ConeOrder> = [
  { label: 'a and b/c', directories: ['a', 'b/c'] },
  { label: 'd and d/deep', directories: ['d', 'd/deep'] },
  { label: 'd and D/deep, case ignored', directories: ['d', 'D/deep'], ignoreCase: true },
  { label: 'd and D/deep, case kept', directories: ['d', 'D/deep'], ignoreCase: false },
  { label: 'd/deep and D/m, case ignored', directories: ['d/deep', 'D/m'], ignoreCase: true },
  { label: 'D/m/n and d/m, case ignored', directories: ['D/m/n', 'd/m'], ignoreCase: true },
  { label: 'two names above U+D7FF', directories: BYTE_ORDER_NAMES },
];

const caseStates = ({ ignoreCase }: ConeOrder): ReadonlyArray<Step> =>
  ignoreCase === undefined ? [] : [git('config', 'core.ignorecase', String(ignoreCase))];

const setRow = (order: ConeOrder): TwinRow => ({
  label: `set --cone with ${order.label}`,
  states: caseStates(order),
  git: [['sparse-checkout', 'set', '--cone', '--end-of-options', ...order.directories]],
  tsgit: (repo) => repo.sparseCheckout.set({ patterns: order.directories, cone: true }),
});

const addRow = (order: ConeOrder, start = 'nope'): TwinRow => ({
  label: `add with ${order.label}, after set --cone ${start}`,
  states: [...caseStates(order), git('sparse-checkout', 'set', '--cone', start)],
  git: [['sparse-checkout', 'add', '--end-of-options', ...order.directories]],
  tsgit: (repo) => repo.sparseCheckout.add({ patterns: order.directories }),
});

const WRITTEN_ROWS: ReadonlyArray<TwinRow> = [
  ...CONE_ORDERS.map(setRow),
  ...CONE_ORDERS.map((order) => addRow(order)),
  addRow({ label: 'D/m, case ignored', directories: ['D/m'], ignoreCase: true }, 'd/deep'),
];

const LIST_ROW: TwinRow = {
  label: 'list',
  states: [git('sparse-checkout', 'set', '--cone', ...BYTE_ORDER_NAMES)],
  git: [['-c', 'core.quotePath=false', 'sparse-checkout', 'list']],
  tsgit: (repo) => repo.sparseCheckout.list(),
};

const HEADER = '/*\n!/*/\n';
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);

const trackedIn =
  (name: string): Step =>
  async (repo) => {
    await write(repo, name, `${name}\n`);
    commitAll(repo, name);
    await settle(repo);
  };

const EXCLAMATION_ROW: TwinRow = {
  ...REAPPLY,
  states: [
    trackedIn('!bang/f'),
    git('sparse-checkout', 'set', '--cone', 'd'),
    patternFileOf(`${HEADER}/!bang/\n`),
  ],
};

/** The pattern files git reads as a cone. */
const CONE_SHAPES: Readonly<Record<string, string>> = {
  empty: '',
  'root line only': '/*\n',
  header: HEADER,
  'no header': '/d/\n',
  repeated: `${HEADER}/d/\n/d/\n`,
  comment: `${HEADER}# c\n/d/\n`,
  'blank lines': `${HEADER}\n/d/\n\n`,
  CRLF: '/*\r\n!/*/\r\n/d/\r\n',
  'repeated, then a parent': `${HEADER}/d/\n/d/\n!/d/*/\n`,
  'repeated, then a parent twice': `${HEADER}/d/\n/d/\n!/d/*/\n!/d/*/\n`,
  'parent line apart': `${HEADER}/d/\n/b/\n!/d/*/\n`,
  'header last': `/d/\n${HEADER}`,
  'header reversed': '!/*/\n/*\n/d/\n',
  'trailing space': `${HEADER}/d/ \n`,
  'directory and child': `${HEADER}/d/\n/d/deep/\n`,
  'no final newline': `${HEADER}/d/`,
  'exclamation mark': `${HEADER}/!d/\n`,
  'double slash': `${HEADER}/a//m/\n`,
  'dot segment': `${HEADER}/./d/\n`,
  'negation line twice': `${HEADER}!/*/\n/d/\n`,
  'root line again': `${HEADER}/d/\n/*\n`,
  'parent only': `${HEADER}/a/\n!/a/*/\n`,
  'star directory': `${HEADER}/*/\n`,
  'negation line only': '!/*/\n',
  'root line twice': '/*\n/*\n',
  'child before parent': `${HEADER}/a/m/\n/a/\n!/a/*/\n`,
  'byte order mark': `${BYTE_ORDER_MARK + HEADER}/d/\n`,
  'escaped star below': `${HEADER}/a/\\*/\n`,
  NUL: `${HEADER}/d/\0x\n`,
  'child twice': `${HEADER}/a/\n!/a/*/\n/a/m/\n/a/m/\n`,
  'backslash before bracket': `${HEADER}/a\\\\[x/\n`,
};

/** The pattern files git matches as patterns even in cone mode. */
const OTHER_SHAPES: Readonly<Record<string, string>> = {
  'negation before its directory': `${HEADER}!/d/*/\n/d/\n`,
  'no closing slash': `${HEADER}/d\n`,
  'no opening slash': `${HEADER}d/\n`,
  'negated directory': `${HEADER}!/d/\n`,
  bracket: `${HEADER}/d[/\n`,
  'lone backslash': `${HEADER}/d\\x/\n`,
  'lone backslash then escape': `${HEADER}/d\\x\\\\/\n`,
  'two stars': `${HEADER}/d/**/\n`,
  'star, no slash': `${HEADER}/d/*\n`,
  'parent then directory': `${HEADER}/d/\n!/d/*/\n/d/\n`,
  'slash only': `${HEADER}//\n`,
  'star below, not negated': `${HEADER}/a/*/\n`,
  'negated root line': `${HEADER}!/*\n`,
  'spaces only': `${HEADER}   \n/d/\n`,
  'escaped space at the end': `${HEADER}/d/\\ \n`,
  'comment after a space': `${HEADER} # c\n/d/\n`,
  'escaped comment mark': `${HEADER}\\#x\n/d/\n`,
  'trailing tab': `${HEADER}/d/\t\n`,
  'CR then space': `${HEADER}/d/\r \n`,
  'negation alone': `${HEADER}!/a/*/\n`,
  'negation twice': `${HEADER}/a/\n!/a/*/\n!/a/*/\n`,
};

/** Read with `core.ignorecase` on: git then folds the case of the names within the file. */
const FOLDED_CONE_SHAPES: Readonly<Record<string, string>> = {
  'parent line in another case': `${HEADER}/D/\n!/d/*/\n`,
  'two cases, then a parent': `${HEADER}/d/\n/D/\n!/d/*/\n`,
  'two cases, then a parent in the second': `${HEADER}/D/\n/d/\n!/D/*/\n`,
};
const FOLDED_OTHER_SHAPES: Readonly<Record<string, string>> = {
  'parent, then directory in another case': `${HEADER}/D/\n!/D/*/\n/d/\n`,
};

type ShapeVerb = 'list' | 'reapply' | 'set b' | 'add e';
type VerbRun = Pick<TwinRow, 'git' | 'tsgit'>;

const SHAPE_VERBS: Readonly<Record<ShapeVerb, VerbRun>> = {
  list: LIST_ROW,
  reapply: REAPPLY,
  'set b': {
    git: [['sparse-checkout', 'set', '--end-of-options', 'b']],
    tsgit: (repo) => repo.sparseCheckout.set({ patterns: ['b'] }),
  },
  'add e': {
    git: [['sparse-checkout', 'add', '--end-of-options', 'e']],
    tsgit: (repo) => repo.sparseCheckout.add({ patterns: ['e'] }),
  },
};

const CONE_START = git('sparse-checkout', 'set', '--cone', 'd', 'a', 'b', 'e');
const FOLDED_CONE_START: Step = async (repo) => {
  await git('config', 'core.ignorecase', 'true')(repo);
  await CONE_START(repo);
};
const PATTERNS_START = git('sparse-checkout', 'set', '--no-cone', '*');

/** An ignored file in every directory, tracked or not, to see what a verb cleans. */
const ignoredEverywhere: Step = async (repo) => {
  for (const directory of SHAPE_IGNORED_DIRECTORIES) {
    await write(repo, `${directory}/i.log`, 'ignored\n');
  }
};

interface ShapeCase {
  readonly label: string;
  readonly text: string;
  readonly start: Step;
  readonly verbs: ReadonlyArray<ShapeVerb>;
}

const shapeCases = (
  shapes: Readonly<Record<string, string>>,
  start: Step,
  verbsOf: (label: string) => ReadonlyArray<ShapeVerb>,
): ReadonlyArray<ShapeCase> =>
  Object.entries(shapes).map(([label, text]) => ({ label, text, start, verbs: verbsOf(label) }));

/** Without a cone, a NUL is matched as a character by tsgit, and a CR before a space is kept. */
const patternVerbsOf = (label: string): ReadonlyArray<ShapeVerb> => {
  if (label === 'NUL') return ['set b'];
  if (label === 'CR then space') return ['reapply', 'set b'];
  return ['reapply', 'set b', 'add e'];
};

const coneVerbs = (): ReadonlyArray<ShapeVerb> => ['list', 'reapply', 'set b', 'add e'];
const degradedVerbs = (): ReadonlyArray<ShapeVerb> => ['list', 'reapply', 'set b'];

const READ_AS_CONE = [
  ...shapeCases(CONE_SHAPES, CONE_START, coneVerbs),
  ...shapeCases(FOLDED_CONE_SHAPES, FOLDED_CONE_START, coneVerbs),
];
const READ_AS_PATTERNS = [
  ...shapeCases(OTHER_SHAPES, CONE_START, degradedVerbs),
  ...shapeCases(FOLDED_OTHER_SHAPES, FOLDED_CONE_START, degradedVerbs),
];
const WITHOUT_CONE = shapeCases(
  { ...CONE_SHAPES, ...OTHER_SHAPES },
  PATTERNS_START,
  patternVerbsOf,
);

interface VerbEnd {
  readonly verb: ShapeVerb;
  readonly refused: boolean;
  readonly state: TwinState;
  readonly listed: unknown;
}

interface ShapeOutcome {
  readonly git: ReadonlyArray<VerbEnd>;
  readonly tsgit: ReadonlyArray<VerbEnd>;
}

/** git C-quotes a listed directory that holds a backslash. */
const unquoted = (line: string): string =>
  line.startsWith('"') ? line.slice(1, -1).replace(/\\(.)/g, '$1') : line;

const printedLines = (stdout: string): ReadonlyArray<string> =>
  stdout.split('\n').slice(0, -1).map(unquoted);

const isCone = (label: string): boolean => label in CONE_SHAPES || label in FOLDED_CONE_SHAPES;

/** Each verb of the case on a fresh pair of copies: git's ends beside tsgit's. */
const runShape = async (
  run: TwinRunner['run'],
  { label, text, start, verbs }: ShapeCase,
): Promise<ShapeOutcome> => {
  const ends: { git: VerbEnd[]; tsgit: VerbEnd[] } = { git: [], tsgit: [] };
  for (const verb of verbs) {
    const states = [start, patternFileOf(text), ignoredEverywhere];
    const end = await run({ ...SHAPE_VERBS[verb], label, states });
    const listing = verb === 'list';
    ends.git.push({
      verb,
      refused: end.gitExit !== 0,
      state: end.gitState,
      listed: listing ? { cone: isCone(label), patterns: printedLines(end.gitStdout) } : undefined,
    });
    ends.tsgit.push({
      verb,
      refused: end.refusal !== undefined,
      state: end.tsgitState,
      listed: listing ? end.answer : undefined,
    });
  }
  return ends;
};

const labelledShapes = (cases: ReadonlyArray<ShapeCase>) =>
  cases.map((shape) => [shape.label, shape] as const);

const labelled = (rows: ReadonlyArray<TwinRow>) => rows.map((row) => [row.label, row] as const);

const runsHere = (row: TwinRow): boolean => POSIX || row.posixOnly !== true;

const expectSameEnd = (outcome: TwinOutcome): void => {
  expect(outcome.gitExit).toBe(0);
  expect(outcome.refusal).toBeUndefined();
  expect(outcome.tsgitState).toEqual(outcome.gitState);
};

describe.skipIf(!GIT_AVAILABLE)('sparse-checkout beside git', () => {
  let twins: TwinRunner;

  beforeAll(async () => {
    twins = await createTwinRunner();
  }, TWIN_TIMEOUT_MS);

  afterAll(async () => {
    await twins.dispose();
  });

  describe('Given sparse checkout on and no pattern file, after a refused set', () => {
    describe.each(labelled(ABSENT_ROWS))('When git and tsgit run %s', (_label, row) => {
      it.runIf(runsHere(row))(
        'Then both accept it and end in the same state',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });

  describe('Given a narrowed work tree whose pattern file was deleted', () => {
    describe.each(labelled([...sameCommitRows(DELETED_CONE), ...VERB_ROWS]))(
      'When git and tsgit run %s',
      (_label, row) => {
        it(
          'Then both accept it and end in the same state',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameEnd(result);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given a full work tree or a narrow cone', () => {
    describe.each(labelled(WRITTEN_ROWS))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both write the same pattern file and end in the same state',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });

  describe('Given a cone of two directories named above U+D7FF', () => {
    describe('When git and tsgit list it', () => {
      it(
        'Then both list them in the same order',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(LIST_ROW);

          // Assert
          expectSameEnd(result);
          expect(result.answer).toEqual({
            cone: true,
            patterns: result.gitStdout.trimEnd().split('\n'),
          });
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });

  describe('Given a narrowed work tree and an empty pattern file', () => {
    describe.each(labelled(EMPTY_FILE_ROWS))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both accept it and end in the same state',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });

  describe('Given a cone file naming a directory that starts with an exclamation mark', () => {
    describe.each(labelled([EXCLAMATION_ROW]))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both accept it and end in the same state',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)(
  'a cone git wrote for a name that holds a bracket',
  () => {
    let twins: TwinRunner;

    beforeAll(async () => {
      twins = await createTwinRunner({ tracked: [BRACKET_FILE], editedAhead: [BRACKET_FILE] });
    }, TWIN_TIMEOUT_MS);

    afterAll(async () => {
      await twins.dispose();
    });

    describe('Given the work tree narrowed to that directory', () => {
      describe.each(labelled(BRACKET_ROWS))('When git and tsgit run %s', (_label, row) => {
        it(
          'Then both accept it and end in the same state',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameEnd(result);
          },
          TWIN_TIMEOUT_MS,
        );
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE)('the shapes of a pattern file beside git', () => {
  let twins: TwinRunner;

  beforeAll(async () => {
    twins = await createTwinRunner({ tracked: SHAPE_TRACKED });
  }, TWIN_TIMEOUT_MS);

  afterAll(async () => {
    await twins.dispose();
  });

  describe('Given cone mode and a file git reads as a cone', () => {
    describe.each(labelledShapes(READ_AS_CONE))(
      'When each verb meets the shape: %s',
      (_label, shape) => {
        it(
          'Then tsgit lists, keeps, cleans and writes what git does',
          async () => {
            // Arrange
            const sut = runShape;

            // Act
            const result = await sut(twins.run, shape);

            // Assert
            expect(result.tsgit).toEqual(result.git);
            expect(result.git.map((end) => end.refused)).toEqual(shape.verbs.map(() => false));
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given cone mode and a file git reads as patterns', () => {
    describe.each(labelledShapes(READ_AS_PATTERNS))(
      'When each verb meets the shape: %s',
      (_label, shape) => {
        it(
          'Then tsgit lists, keeps and writes what git does',
          async () => {
            // Arrange
            const sut = runShape;

            // Act
            const result = await sut(twins.run, shape);

            // Assert
            expect(result.tsgit).toEqual(result.git);
            expect(result.git.map((end) => end.refused)).toEqual(shape.verbs.map(() => false));
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given non-cone mode', () => {
    describe.each(labelledShapes(WITHOUT_CONE))(
      'When each verb meets the shape: %s',
      (_label, shape) => {
        it(
          'Then tsgit keeps and writes what git does',
          async () => {
            // Arrange
            const sut = runShape;

            // Act
            const result = await sut(twins.run, shape);

            // Assert
            expect(result.tsgit).toEqual(result.git);
            expect(result.git.map((end) => end.refused)).toEqual(shape.verbs.map(() => false));
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });
});
