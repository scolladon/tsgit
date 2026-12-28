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
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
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
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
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
const PATTERN_LOCK = `${PATTERN_FILE}.lock`;
const SETTLE_AGE_MS = 10_000;
const TWIN_TIMEOUT_MS = 60_000;
const FATAL_EXIT = 128;
const TRACKED = ['d/x', 'd/y', 'd/deep/k', 'e/z', 'top'] as const;
const THIRD_LEVEL_FILE = 'a/m/o/f';
const SHAPE_TRACKED = ['a/m/f', THIRD_LEVEL_FILE, 'a/n/f', 'a/q', 'b/c/f'] as const;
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
  /** Run in both copies before their end is read: it gives back the rights a state took away. */
  readonly after?: Step;
  /** tsgit reaches the bare peer of its copy over HTTP. */
  readonly served?: true;
  readonly posixOnly?: true;
}

interface TwinState {
  readonly config: string | null;
  readonly worktreeConfig: string;
  readonly patterns: string | null;
  readonly patternLock: string | null;
  /** Where the pattern file leads when it is a link. */
  readonly patternLink: string | null;
  readonly disk: Readonly<Record<string, string>>;
  readonly bits: string;
  readonly locked: boolean;
  readonly headTree: string;
}

interface GitRun {
  readonly gitExit: number;
  /** What the last command run printed. */
  readonly gitStdout: string;
  /** What it said, untranslated. */
  readonly gitStderr: string;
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
  await rm(path.join(repo, GIT_DIRECTORY, 'hooks'), { recursive: true, force: true });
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

const ABSENT_CODES: ReadonlyArray<string | undefined> = ['ENOENT', 'ENOTDIR'];
const isMissing = (error: unknown): boolean =>
  ABSENT_CODES.includes((error as NodeJS.ErrnoException).code);

const gitFile = async (repo: string, name: string): Promise<string | null> => {
  try {
    return await readFile(path.join(repo, GIT_DIRECTORY, name), 'latin1');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

/** `EINVAL`: the file is there and is no link. Windows says `UNKNOWN`. */
const patternLinkOf = async (repo: string): Promise<string | null> => {
  try {
    return await readlink(path.join(repo, GIT_DIRECTORY, PATTERN_FILE));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (isMissing(error) || code === 'EINVAL' || code === 'UNKNOWN') return null;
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
  patternLock: await gitFile(repo, PATTERN_LOCK),
  patternLink: await patternLinkOf(repo),
  disk: await diskOf(repo),
  bits: tryGitIn(repo, STORED_BITS).stdout,
  locked: await isLocked(repo),
  headTree: tryGitIn(repo, ['rev-parse', 'HEAD^{tree}']).stdout,
});

const untranslated = (): NodeJS.ProcessEnv => ({ ...runGitEnv(), LC_ALL: 'C' });

const runGitSteps = (repo: string, commands: TwinRow['git']): GitRun => {
  let last: GitRun = { gitExit: 0, gitStdout: '', gitStderr: '' };
  for (const args of commands) {
    const { exitCode, stdout, stderr } = tryRunGitWithExit(['-C', repo, ...args], {
      env: untranslated(),
    });
    last = { gitExit: exitCode, gitStdout: stdout, gitStderr: stderr };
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

interface Twins {
  readonly gitRepo: string;
  readonly tsgitRepo: string;
}

interface TwinRunner {
  /** The two copies of a row, in its state, before any verb runs. */
  readonly make: (row: TwinRow) => Promise<Twins>;
  readonly run: (row: TwinRow) => Promise<TwinOutcome>;
  readonly dispose: () => Promise<void>;
}

const createTwinRunner = async (content: SeedContent = {}): Promise<TwinRunner> => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-sparse-arguments-')));
  const seed = path.join(root, 'seed');
  await buildSeed(seed, content);
  const startedSeeds = new Map<Step, Promise<string>>();
  let counter = 0;
  const copyOf = async (source: string, name: string): Promise<string> => {
    const repo = path.join(root, name);
    await cp(source, repo, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    return repo;
  };
  const buildStartedSeed = async (start: Step, name: string): Promise<string> => {
    const repo = await copyOf(seed, name);
    await settle(repo);
    await start(repo);
    return repo;
  };
  const startedSeed = (start: Step): Promise<string> => {
    const known = startedSeeds.get(start);
    if (known !== undefined) return known;
    const built = buildStartedSeed(start, `seed-${startedSeeds.size}`);
    startedSeeds.set(start, built);
    return built;
  };
  const makeTwin = async (name: string, row: TwinRow): Promise<string> => {
    const [first, ...rest] = row.states;
    const shared = first !== undefined && row.start === undefined && SHARED_STARTS.has(first);
    const repo = await copyOf(shared ? await startedSeed(first) : seed, name);
    if (row.start !== undefined) gitIn(repo, ['checkout', '-q', row.start]);
    await settle(repo);
    for (const step of shared ? rest : row.states) await step(repo);
    return repo;
  };
  const make = async (row: TwinRow): Promise<Twins> => {
    counter += 1;
    const gitRepo = await makeTwin(`git-${counter}`, row);
    return { gitRepo, tsgitRepo: await makeTwin(`tsgit-${counter}`, row) };
  };
  return {
    make,
    run: async (row) => {
      const { gitRepo, tsgitRepo } = await make(row);
      const gitRun = runGitSteps(gitRepo, row.git);
      if (row.served === true) servePeer(tsgitRepo);
      const tsgitRun = await runTsgit(tsgitRepo, row);
      for (const repo of [gitRepo, tsgitRepo]) await row.after?.(repo);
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
const CONE_OF_D = git('sparse-checkout', 'set', '--cone', 'd');
const PATTERNS_OF_D = git('sparse-checkout', 'set', '--no-cone', '/d/');
const DELETED_CONE = [CONE_OF_D, patternFileDeleted];
const DELETED_PATTERNS = [PATTERNS_OF_D, patternFileDeleted];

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

/** A cone only once the case of its lines is folded: read apart, `D` is no directory of the file. */
const FOLDED_PARENT_ROWS: ReadonlyArray<TwinRow> = consumerRows(
  [
    CONE_OF_D,
    git('config', 'core.ignorecase', 'true'),
    patternFileOf('/*\n!/*/\n/d/deep/\n/d/\n!/D/*/\n'),
  ],
  'top',
).filter(({ label }) => label === 'checkout of a branch ahead' || label === 'reset --hard');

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

/** A directory whose name holds a backslash, then a character a regular expression may call a line end. */
const LINE_END_ROWS: ReadonlyArray<TwinRow> = [
  { label: 'U+2028', end: String.fromCodePoint(0x2028) },
  { label: 'U+2029', end: String.fromCodePoint(0x2029) },
  { label: 'a CR', end: '\r' },
].map(({ label, end }) => ({
  ...REAPPLY,
  label: `reapply over an escaped backslash, then ${label} after a lone one`,
  states: [
    trackedIn(`\\${end}x/f`),
    git('sparse-checkout', 'set', '--cone', '--skip-checks', `\\${end}x`),
    (repo) => write(repo, `\\${end}x/i.log`, 'ignored\n'),
    patternFileOf(`${HEADER}/\\\\\\${end}x/\n`),
  ],
  posixOnly: true,
}));

const PLAIN_FILE = 'x/f';
const CR_FILE = 'x\r/f';
const TAB_FILE = '\t/f';

interface OneDirectoryRow {
  readonly row: TwinRow;
  readonly tracked: ReadonlyArray<string>;
  readonly kept: string;
}

/** Of two tracked files, a pattern file of one line keeps the one in the directory it names. */
const oneDirectoryRow = (
  label: string,
  text: string,
  [kept, dropped]: readonly [string, string],
  ignoreCase: boolean,
): OneDirectoryRow => ({
  row: {
    ...REAPPLY,
    label: `reapply over ${label}, core.ignorecase ${ignoreCase}`,
    states: [
      trackedIn(kept),
      trackedIn(dropped),
      git('config', 'core.ignorecase', String(ignoreCase)),
      git('sparse-checkout', 'set', '--no-cone', '*'),
      patternFileOf(text),
    ],
  },
  tracked: [kept, dropped],
  kept,
});

const CONTROL_NAME_ROWS: ReadonlyArray<OneDirectoryRow> = [
  oneDirectoryRow('a line that ends in two CRs', 'x\r\r\n', [CR_FILE, PLAIN_FILE], false),
  oneDirectoryRow('a line that ends in two CRs', 'x\r\r\n', [CR_FILE, PLAIN_FILE], true),
  oneDirectoryRow('a line of one tab', '\t\n', [TAB_FILE, PLAIN_FILE], false),
];

const crlfIgnoreFile: Step = (repo) => write(repo, '.gitignore', '*.log\r\n');

/** The seed leaves an ignored file in `e`, which no tracked file keeps once the cone is `d`. */
const CRLF_IGNORE_ROW: TwinRow = {
  label: 'set --cone d',
  states: [crlfIgnoreFile],
  git: [['sparse-checkout', 'set', '--cone', 'd']],
  tsgit: (repo) => repo.sparseCheckout.set({ patterns: ['d'], cone: true }),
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
  'slash at the end': `${HEADER}/a/\n!/a/*/\n/a//\n`,
  'third level, no parents': `${HEADER}/a/m/o/\n`,
  'third level, first parent only': `${HEADER}/a/\n!/a/*/\n/a/m/o/\n`,
  'third level, second parent only': `${HEADER}/a/m/\n!/a/m/*/\n/a/m/o/\n`,
  'second level parent alone': `${HEADER}/a/m/\n!/a/m/*/\n`,
  'third level, then the root line': `${HEADER}/a/m/o/\n/*\n`,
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
  'tab line': `${HEADER}\t\n/d/\n`,
  'spaces then CR': `${HEADER}  \r\n/d/\n`,
  'CR alone': `${HEADER}\r\n/d/\n`,
  'NUL first': `${HEADER}\0x\n/d/\n`,
  'NUL no slash': `${HEADER}/d\0x\r\n`,
  'negation twice': `${HEADER}/a/\n!/a/*/\n!/a/*/\n`,
  'wildcard line': `${HEADER}/d/\n*.c\n`,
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

type ShapeVerb = 'list' | 'reapply' | 'add e' | 'add';
type VerbRun = Pick<TwinRow, 'git' | 'tsgit'>;

const SHAPE_VERBS: Readonly<Record<ShapeVerb, VerbRun>> = {
  list: LIST_ROW,
  reapply: REAPPLY,
  'add e': {
    git: [['sparse-checkout', 'add', '--end-of-options', 'e']],
    tsgit: (repo) => repo.sparseCheckout.add({ patterns: ['e'] }),
  },
  add: {
    git: [['sparse-checkout', 'add']],
    tsgit: (repo) => repo.sparseCheckout.add({ patterns: [] }),
  },
};

const CONE_START = git('sparse-checkout', 'set', '--cone', 'd', 'a', 'b', 'e');
const FOLDED_CONE_START: Step = async (repo) => {
  await git('config', 'core.ignorecase', 'true')(repo);
  await CONE_START(repo);
};
const PATTERNS_START = git('sparse-checkout', 'set', '--no-cone', '*');

/** The starts many rows share: made once in a copy of the seed, which the twins then copy. */
const SHARED_STARTS: ReadonlySet<Step> = new Set([
  CONE_OF_D,
  PATTERNS_OF_D,
  CONE_START,
  FOLDED_CONE_START,
  PATTERNS_START,
]);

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

/** Without a cone, tsgit keeps a CR before a space. */
const patternVerbsOf = (label: string): ReadonlyArray<ShapeVerb> =>
  label === 'CR then space' ? ['reapply'] : ['reapply', 'add e', 'add'];

const coneVerbs = (): ReadonlyArray<ShapeVerb> => ['list', 'reapply', 'add e', 'add'];
const ADDING_VERBS: ReadonlyArray<ShapeVerb> = ['add e', 'add'];

const READ_AS_CONE = [
  ...shapeCases(CONE_SHAPES, CONE_START, coneVerbs),
  ...shapeCases(FOLDED_CONE_SHAPES, FOLDED_CONE_START, coneVerbs),
];
const READ_AS_PATTERNS = [
  ...shapeCases(OTHER_SHAPES, CONE_START, coneVerbs),
  ...shapeCases(FOLDED_OTHER_SHAPES, FOLDED_CONE_START, coneVerbs),
];
const WITHOUT_CONE = shapeCases(
  { ...CONE_SHAPES, ...OTHER_SHAPES },
  PATTERNS_START,
  patternVerbsOf,
);

/** `set` never reads the file it replaces, so one file no cone can come from stands for all. */
const SET_OVER_FILE_ROWS: ReadonlyArray<TwinRow> = [
  { mode: 'cone mode', start: CONE_START },
  { mode: 'cone mode, case ignored', start: FOLDED_CONE_START },
  { mode: 'non-cone mode', start: PATTERNS_START },
].map(({ mode, start }) => ({
  label: `set b, from ${mode}`,
  states: [start, patternFileOf(`${HEADER}/d/\n*.c\n`), ignoredEverywhere],
  git: [['sparse-checkout', 'set', '--end-of-options', 'b']],
  tsgit: (repo) => repo.sparseCheckout.set({ patterns: ['b'] }),
}));

/** A cone file no verb writes: git's walk of the index stops at `a/m`, which no line names. */
const THIRD_LEVEL_ALONE = [CONE_START, patternFileOf(`${HEADER}/a/m/o/\n`)];

const THIRD_LEVEL_ROWS: ReadonlyArray<TwinRow> = [
  ...consumerRows(THIRD_LEVEL_ALONE, 'top'),
  {
    label: 'add of an edited file the walk hides',
    states: [
      ...THIRD_LEVEL_ALONE,
      git('sparse-checkout', 'reapply'),
      ignoredEverywhere,
      edit(THIRD_LEVEL_FILE),
    ],
    git: [['add', THIRD_LEVEL_FILE]],
    tsgit: (repo) => repo.add([THIRD_LEVEL_FILE]),
  },
  {
    label: 'reset --mixed over paths the index lost',
    states: [
      ...THIRD_LEVEL_ALONE,
      git('sparse-checkout', 'reapply'),
      git('rm', '-rq', '--cached', '--sparse', 'a'),
    ],
    git: [['reset', '-q', '--mixed', 'HEAD']],
    tsgit: (repo) => repo.reset({ mode: 'mixed', rev: 'HEAD' }),
  },
];

interface VerbEnd {
  readonly verb: ShapeVerb;
  readonly refused: boolean;
  readonly state: TwinState;
  readonly listed: unknown;
}

interface ShapeOutcome {
  readonly git: ReadonlyArray<VerbEnd>;
  readonly tsgit: ReadonlyArray<VerbEnd>;
  /** tsgit's refusal under each verb it refused. */
  readonly refusals: Readonly<Record<string, TsgitErrorData>>;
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
  const refusals: Record<string, TsgitErrorData> = {};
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
    if (end.refusal !== undefined) refusals[verb] = end.refusal;
  }
  return { ...ends, refusals };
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

type ArgumentVerb = 'set' | 'add';

interface VerbArguments {
  readonly patterns: ReadonlyArray<string>;
  readonly cone?: boolean;
  readonly skipChecks?: true;
}

const endOfOptions = (patterns: ReadonlyArray<string>): ReadonlyArray<string> =>
  patterns.length === 0 ? [] : ['--end-of-options', ...patterns];

const modeFlag = (cone: boolean | undefined): ReadonlyArray<string> => {
  if (cone === undefined) return [];
  return [cone ? '--cone' : '--no-cone'];
};

/** An argument as a title shows it: quoted when a blank or nothing would not be seen. */
const shownArgument = (argument: string): string =>
  /^\S+$/.test(argument) ? argument : JSON.stringify(argument);

/** One verb with its arguments, spelled for git and for tsgit. */
const verbRun = (verb: ArgumentVerb, input: VerbArguments): VerbRun & { readonly name: string } => {
  const flags = [...modeFlag(input.cone), ...(input.skipChecks === true ? ['--skip-checks'] : [])];
  const { cone: _cone, ...addInput } = input;
  return {
    name: [verb, ...flags, ...input.patterns.map(shownArgument)].join(' '),
    git: [['sparse-checkout', verb, ...flags, ...endOfOptions(input.patterns)]],
    tsgit: (repo) =>
      verb === 'set' ? repo.sparseCheckout.set(input) : repo.sparseCheckout.add(addInput),
  };
};

const KEPT_LOG = 'e/keep.log';
/** Ignored content outside the cone: any apply of a cone without `e` deletes it. */
const ignoredOutside: Step = (repo) => write(repo, KEPT_LOG, 'ignored\n');

const CONE_ON_D = [CONE_OF_D, ignoredOutside];
const PATTERNS_ON_D = [PATTERNS_OF_D];

interface ArgumentCase {
  readonly patterns: ReadonlyArray<string>;
  /** What the arguments meet, when the names alone do not tell. */
  readonly over?: string;
  readonly made?: ReadonlyArray<Step>;
  readonly posixOnly?: true;
}

/** The case under `set --cone` from a full work tree, and under `add` from the cone of `d`. */
const underBothVerbs = (
  { patterns, over, made = [], posixOnly }: ArgumentCase,
  extra: Pick<VerbArguments, 'skipChecks'> = {},
): ReadonlyArray<TwinRow> =>
  (['set', 'add'] as const).map((verb) => {
    const setting = verb === 'set';
    const run = verbRun(verb, { patterns, ...extra, ...(setting ? { cone: true } : {}) });
    return {
      label: over === undefined ? run.name : `${run.name}, over ${over}`,
      states: [...(setting ? [] : CONE_ON_D), ...made],
      git: run.git,
      tsgit: run.tsgit,
      ...(posixOnly === undefined ? {} : { posixOnly }),
    };
  });

type DirectoryFault = Extract<
  TsgitErrorData,
  { readonly code: 'SPARSE_DIRECTORY_INVALID' }
>['reason'];

const directoryRefused = (directory: string, reason: DirectoryFault): TsgitErrorData => ({
  code: 'SPARSE_DIRECTORY_INVALID',
  directory,
  reason,
});
const NOT_A_CONE: TsgitErrorData = { code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'not-cone' };
const NO_PATTERN_FILE: TsgitErrorData = { code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'absent' };

interface RefusedRow {
  readonly row: TwinRow;
  readonly refusal: TsgitErrorData;
}

const refusedAs =
  (refusal: TsgitErrorData) =>
  (row: TwinRow): RefusedRow => ({ row, refusal });

const refusedCase =
  (reason: DirectoryFault, directory?: string) =>
  (argumentCase: ArgumentCase): ReadonlyArray<RefusedRow> =>
    underBothVerbs(argumentCase).map(
      refusedAs(directoryRefused(directory ?? (argumentCase.patterns[0] as string), reason)),
    );

const linkAdded: Step = async (repo) => {
  await symlink('d', path.join(repo, 'link'));
  gitIn(repo, ['add', 'link']);
};

const gitlinkAdded: Step = async (repo) => {
  const commit = gitIn(repo, ['rev-parse', 'HEAD']).trim();
  gitIn(repo, ['update-index', '--add', '--cacheinfo', `160000,${commit},sub`]);
  await mkdir(path.join(repo, 'sub'));
};

const addedToIndex =
  (name: string, ...flags: ReadonlyArray<string>): Step =>
  async (repo) => {
    await write(repo, name, `${name}\n`);
    gitIn(repo, ['add', ...flags, '--', name]);
  };

const unmergedAt =
  (...stages: ReadonlyArray<number>): Step =>
  async (repo) => {
    const id = gitIn(repo, ['rev-parse', ':d/x']).trim();
    const removed = `0 ${'0'.repeat(id.length)}\td/x\n`;
    const staged = stages.map((stage) => `100644 ${id} ${stage}\td/x\n`);
    runGit(['-C', repo, 'update-index', '--index-info'], {
      input: [removed, ...staged].join(''),
    });
  };

const BACKSLASH_FILE = 'w\\s/f';

const TRACKED_PATHS: ReadonlyArray<ArgumentCase> = [
  { patterns: ['d/x'] },
  { patterns: ['e/z'] },
  { patterns: ['top'] },
  { patterns: ['link'], over: 'a tracked symlink', made: [linkAdded], posixOnly: true },
  { patterns: ['sub'], over: 'a gitlink', made: [gitlinkAdded] },
  {
    patterns: ['d/x'],
    over: 'an entry with the skip-worktree bit',
    made: [git('update-index', '--skip-worktree', 'd/x')],
  },
  { patterns: ['d/new'], over: 'a staged entry', made: [addedToIndex('d/new')] },
  { patterns: ['d/new'], over: 'an intent to add', made: [addedToIndex('d/new', '-N')] },
  {
    patterns: [BACKSLASH_FILE],
    over: 'a tracked file',
    made: [addedToIndex(BACKSLASH_FILE, '--sparse')],
    posixOnly: true,
  },
];

const ARGUMENT_FAULTS: ReadonlyArray<RefusedRow> = [
  ...TRACKED_PATHS.flatMap(refusedCase('tracked-path')),
  ...[['/d'], ['/d/x'], ['/']].flatMap((patterns) => refusedCase('leading-slash')({ patterns })),
  ...refusedCase('leading-exclamation-mark')({ patterns: ['!d'] }),
  ...[['d['], ['d]'], ['d*'], ['d?']].flatMap((patterns) =>
    refusedCase('glob-character')({ patterns }),
  ),
  ...[['..'], ['../x'], ['d/../../e']].flatMap((patterns) =>
    refusedCase('outside-repository')({ patterns }),
  ),
  ...['..', '/..'].flatMap((name) =>
    underBothVerbs({ patterns: [name] }, { skipChecks: true }).map(
      refusedAs(directoryRefused(name, 'outside-repository')),
    ),
  ),
];

/** Two arguments: which one git names, and for what. */
const PAIR_FAULTS: ReadonlyArray<RefusedRow> = [
  ...refusedCase('tracked-path', 'd/x')({ patterns: ['d', 'd/x'] }),
  ...refusedCase('tracked-path', 'top')({ patterns: ['top', 'd/x'] }),
  ...refusedCase('leading-slash', '/d')({ patterns: ['/d', 'd/x'] }),
  ...refusedCase('leading-slash', '/d')({ patterns: ['d/x', '/d'] }),
  ...refusedCase('glob-character', 'd*')({ patterns: ['d*', '!d'] }),
  ...refusedCase('leading-exclamation-mark', '!d')({ patterns: ['!d', 'd*'] }),
  ...refusedCase('glob-character', 'd*')({ patterns: ['d*', '/d'] }),
  ...refusedCase('tracked-path', 'd/x')({ patterns: ['d/x', '..'] }),
  ...refusedCase('outside-repository', '..')({ patterns: ['d', '..'] }),
  ...refusedCase('outside-repository', '..')({ patterns: ['..', '../x'] }),
];

const FAULTY_ARGUMENTS = [
  directoryRefused('d/x', 'tracked-path'),
  directoryRefused('/d', 'leading-slash'),
] as const;

const STARTING_MODES = [
  { mode: 'sparse checkout off', states: [], keepsPatterns: false },
  { mode: 'cone mode', states: CONE_ON_D, keepsPatterns: false },
  { mode: 'non-cone mode', states: PATTERNS_ON_D, keepsPatterns: true },
] as const;

interface ModeRow {
  readonly row: TwinRow;
  readonly refusal: TsgitErrorData;
  readonly checked: boolean;
}

const MODE_ROWS: ReadonlyArray<ModeRow> = STARTING_MODES.flatMap(
  ({ mode, states, keepsPatterns }) =>
    ([true, undefined, false] as const).flatMap((cone) =>
      FAULTY_ARGUMENTS.map((refusal) => {
        const patterns = 'directory' in refusal ? [String(refusal.directory)] : [];
        const run = verbRun('set', { patterns, ...(cone === undefined ? {} : { cone }) });
        return {
          row: { label: `${run.name}, from ${mode}`, states, git: run.git, tsgit: run.tsgit },
          refusal,
          checked: cone ?? !keepsPatterns,
        };
      }),
    ),
);
const CHECKED_MODE_ROWS = MODE_ROWS.filter(({ checked }) => checked);
const UNCHECKED_MODE_ROWS = MODE_ROWS.filter(({ checked }) => !checked).map(({ row }) => row);

const namedRow = (
  verb: ArgumentVerb,
  input: VerbArguments,
  over: string,
  states: ReadonlyArray<Step>,
): TwinRow => {
  const { name, git: commands, tsgit } = verbRun(verb, input);
  return { label: `${name}, over ${over}`, states, git: commands, tsgit };
};

const PATTERN_MODE_ROWS: ReadonlyArray<TwinRow> = [
  ...UNCHECKED_MODE_ROWS,
  ...['d/x', '/d'].map((name) =>
    namedRow('add', { patterns: [name] }, 'non-cone mode', PATTERNS_ON_D),
  ),
  ...['d/x', '/d', '!d'].map((name) =>
    namedRow('set', { patterns: [name], cone: false, skipChecks: true }, 'a full work tree', []),
  ),
];

const SKIPPED_ROWS = [['/d'], ['!d'], ['d/x'], ['d*'], ['/']].flatMap((patterns) =>
  underBothVerbs({ patterns }, { skipChecks: true }),
);

const garbageIndex: Step = (repo) => write(repo, `${GIT_DIRECTORY}/index`, 'garbage\n');
const absentIndex: Step = (repo) => rm(path.join(repo, GIT_DIRECTORY, 'index'));
const lockedIndex: Step = (repo) => write(repo, `${GIT_DIRECTORY}/index.lock`, '');

/** A name git looks up in the index as it is written, at stage 0 only. */
const UNTRACKED_ARGUMENTS: ReadonlyArray<ArgumentCase> = [
  { patterns: ['d/x'], over: 'an unmerged path', made: [unmergedAt(1, 2, 3)] },
  ...[1, 2, 3].map((stage) => ({
    patterns: ['d/x'],
    over: `a path at stage ${stage} alone`,
    made: [unmergedAt(stage)],
  })),
  { patterns: ['d/x/'] },
  { patterns: ['sub/'], over: 'a gitlink', made: [gitlinkAdded] },
  { patterns: ['link/x'], over: 'a tracked symlink', made: [linkAdded], posixOnly: true },
  { patterns: [KEPT_LOG], over: 'an untracked file' },
  { patterns: ['nope'] },
  { patterns: ['d/x'], over: 'a removed entry', made: [git('rm', '-q', '--cached', 'd/x')] },
  ...[true, false].map((ignoreCase) => ({
    patterns: ['D/X'],
    over: `d/x, core.ignorecase ${ignoreCase}`,
    made: [git('config', 'core.ignorecase', String(ignoreCase))],
  })),
  { patterns: ['d/x'], over: 'an absent index', made: [absentIndex] },
];

/** The row, then `reapply`: the verb leaves what it holds in memory, `reapply` what the file says. */
const thenReapply = (row: TwinRow): TwinRow => ({
  ...row,
  label: `${row.label}, then reapply`,
  git: [...row.git, ...REAPPLY.git],
  tsgit: async (repo) => {
    await row.tsgit(repo);
    await REAPPLY.tsgit(repo);
  },
});

/** Arguments git resolves to a directory, or to the root, which it leaves out. */
const RESOLVED_ARGUMENTS: ReadonlyArray<ArgumentCase> = [
  { patterns: ['./d'] },
  { patterns: ['./d/x'] },
  { patterns: ['d//x'] },
  { patterns: ['d/./deep'] },
  { patterns: ['d/../e'] },
  { patterns: ['./top'] },
  { patterns: [''] },
  { patterns: ['.'] },
  { patterns: ['d/..'] },
  { patterns: ['  '] },
  { patterns: ['', 'd'] },
  { patterns: ['.', 'e'] },
  { patterns: ['e', 'd/..'] },
  { patterns: [' d '] },
  { patterns: ['d\n'] },
  { patterns: [' d/x'] },
  { patterns: ['d\\x'] },
  { patterns: ['d\\'], posixOnly: true },
  { patterns: ['#c'] },
  { patterns: ['"d"'], posixOnly: true },
];

/** A final `.` or `..` leaves its separator in the name: `reapply` then reads the line back. */
const SEPARATOR_KEPT_ARGUMENTS: ReadonlyArray<ArgumentCase> = [
  { patterns: ['d/deep/..'] },
  { patterns: ['d/deep/../'] },
  { patterns: ['d/deep/.'] },
  { patterns: ['d/deep/.. '] },
  { patterns: ['d/deep/..', 'd/deep'] },
  { patterns: ['d/deep/..', 'd'] },
  { patterns: [' /d/..'] },
  { patterns: [' /'] },
];

/** The root after a leading slash: git writes a line for it, unless nothing but slashes was given. */
const ROOT_ARGUMENTS: ReadonlyArray<ArgumentCase> = [
  { patterns: ['/d/..'] },
  { patterns: ['/.'] },
  { patterns: ['/./'] },
  { patterns: ['/d/deep/..'] },
  { patterns: ['//.'], posixOnly: true },
  { patterns: ['//'], posixOnly: true },
];

/** Written over two lines: the file is no cone, and `reapply` matches its lines as patterns. */
const NEWLINE_ARGUMENTS: ReadonlyArray<ArgumentCase> = [
  { patterns: ['d\ne'] },
  { patterns: ['d\n/e'] },
];

const RESOLVED_ROWS: ReadonlyArray<TwinRow> = [
  ...RESOLVED_ARGUMENTS.flatMap((argumentCase) => underBothVerbs(argumentCase)),
  ...[...SEPARATOR_KEPT_ARGUMENTS, ...NEWLINE_ARGUMENTS]
    .flatMap((argumentCase) => underBothVerbs(argumentCase))
    .map(thenReapply),
  ...ROOT_ARGUMENTS.flatMap((argumentCase) =>
    underBothVerbs(argumentCase, { skipChecks: true }),
  ).map(thenReapply),
];

const NO_ARGUMENT_ROWS: ReadonlyArray<TwinRow> = [
  namedRow('set', { patterns: [], cone: true }, 'a full work tree', []),
  namedRow('set', { patterns: [], cone: false }, 'a full work tree', []),
  namedRow('set', { patterns: [] }, 'cone mode', CONE_ON_D),
  namedRow('set', { patterns: [] }, 'non-cone mode', [PATTERNS_OF_D, ignoredOutside]),
  namedRow('add', { patterns: [] }, 'cone mode', CONE_ON_D),
  namedRow('add', { patterns: [] }, 'non-cone mode', [PATTERNS_OF_D, ignoredOutside]),
].map(thenReapply);

const ORDER_ROWS: ReadonlyArray<RefusedRow> = [
  ...[['d'], ['d/x']]
    .flatMap((patterns) =>
      underBothVerbs({ patterns, over: 'an unreadable index', made: [garbageIndex] }),
    )
    .map(
      refusedAs({ code: 'INVALID_INDEX_HEADER', reason: 'file is shorter than the hash trailer' }),
    ),
  ...refusedCase('leading-slash')({
    patterns: ['/d'],
    over: 'an absent index',
    made: [absentIndex],
  }),
  ...refusedCase('tracked-path')({
    patterns: ['d/x'],
    over: 'a locked index',
    made: [lockedIndex],
  }),
  ...refusedCase('leading-slash')({
    patterns: ['/d'],
    over: 'a locked index',
    made: [lockedIndex],
  }),
  ...refusedCase('outside-repository')({
    patterns: ['..'],
    over: 'a locked index',
    made: [lockedIndex],
  }),
];

const NOT_CONE_FILE = [...CONE_ON_D, patternFileOf(`${HEADER}/d/\n*.c\n`)];
const UNUSABLE_FILES = [
  { over: 'an absent pattern file', states: [...DELETED_CONE, ignoredOutside] },
  { over: 'a file that is not a cone', states: NOT_CONE_FILE },
];

const PATTERN_FILE_ROWS: ReadonlyArray<RefusedRow> = [
  ...[
    namedRow('add', { patterns: ['e'] }, 'an absent file, cone mode', DELETED_CONE),
    namedRow('add', { patterns: ['e'] }, 'an absent file, non-cone mode', DELETED_PATTERNS),
    namedRow('add', { patterns: [] }, 'an absent file, cone mode', DELETED_CONE),
    namedRow('add', { patterns: [] }, 'an absent file, non-cone mode', DELETED_PATTERNS),
    namedRow('add', { patterns: ['e'] }, 'an absent file and a locked index', [
      ...DELETED_CONE,
      lockedIndex,
    ]),
  ].map(refusedAs(NO_PATTERN_FILE)),
  ...UNUSABLE_FILES.flatMap(({ over, states }) =>
    [
      directoryRefused('e/z', 'tracked-path'),
      directoryRefused('/e', 'leading-slash'),
      directoryRefused('..', 'outside-repository'),
    ].map((refusal) => ({
      row: namedRow(
        'add',
        { patterns: ['directory' in refusal ? String(refusal.directory) : ''] },
        over,
        states,
      ),
      refusal,
    })),
  ),
];

/** Permission bits stop nobody on Windows, nor root anywhere. */
const RIGHTS_ENFORCED = POSIX && process.getuid?.() !== 0;
const READ_ONLY_DIRECTORY = 0o555;
const WRITABLE_DIRECTORY = 0o755;

const patternDirectoryAt =
  (mode: number): Step =>
  (repo) =>
    chmod(path.join(repo, GIT_DIRECTORY, 'info'), mode);

const lockBeside =
  (name: string): Step =>
  (repo) =>
    write(repo, `${GIT_DIRECTORY}/${name}.lock`, 'held by another process\n');
const lockedPatterns = lockBeside(PATTERN_FILE);

/** Move the pattern file to `target`, and leave a link that says `link` in its place. */
const patternFileLinked = async (repo: string, target: string, link: string): Promise<void> => {
  const file = path.join(repo, GIT_DIRECTORY, PATTERN_FILE);
  await rename(file, target);
  await symlink(link, file);
};

const SHARED_PATTERNS = 'shared-patterns';
const sharedPatternsOf = (repo: string): string => path.join(repo, GIT_DIRECTORY, SHARED_PATTERNS);
const outsidePatternsOf = (repo: string): string => `${repo}-patterns`;

const linkedPatterns: Step = (repo) =>
  patternFileLinked(repo, sharedPatternsOf(repo), `../${SHARED_PATTERNS}`);

/** `info` is a link to `deep/info`, so `..` from there is `deep` on disk, where its text says `.git`. */
const linkedInfo: Step = async (repo) => {
  const info = path.join(repo, GIT_DIRECTORY, 'info');
  await mkdir(path.join(repo, GIT_DIRECTORY, 'deep'));
  await rename(info, path.join(repo, GIT_DIRECTORY, 'deep', 'info'));
  await symlink('deep/info', info);
};
const deepHeadOf = (repo: string): string => path.join(repo, GIT_DIRECTORY, 'deep', 'HEAD');
const linkedToDeepHead: Step = async (repo) => {
  await linkedInfo(repo);
  await patternFileLinked(repo, deepHeadOf(repo), '../HEAD');
};

/** `info` stands as a file, so no lock can be made in it. */
const patternDirectoryIsFile: Step = async (repo) => {
  const info = path.join(repo, GIT_DIRECTORY, 'info');
  await rename(info, `${info}-moved`);
  await writeFile(info, 'x\n');
};

/** Verbs whose apply would delete the ignored file of `e`. */
const NARROWING = [
  { verb: 'set', input: { patterns: ['d'], cone: true }, states: [] },
  { verb: 'set', input: { patterns: ['d'] }, states: CONE_ON_D },
  { verb: 'add', input: { patterns: ['nope'] }, states: CONE_ON_D },
] as const;

const narrowingRows = (over: string, made: ReadonlyArray<Step>): ReadonlyArray<TwinRow> =>
  NARROWING.map(({ verb, input, states }) =>
    namedRow(verb, input, `${states.length === 0 ? 'a full work tree' : 'a cone'}, ${over}`, [
      ...states,
      ...made,
    ]),
  );

interface HeldBackRow {
  readonly row: TwinRow;
  /** The fields of tsgit's refusal that no temporary path is part of. */
  readonly refusal: Partial<TsgitErrorData>;
  readonly gitSays: string;
}

const heldBack =
  (refusal: Partial<TsgitErrorData>, gitSays: string) =>
  (row: TwinRow): HeldBackRow => ({ row, refusal, gitSays });

const PATTERNS_LOCKED = heldBack(
  { code: 'RESOURCE_LOCKED', resource: 'sparse-checkout' },
  `${PATTERN_LOCK}': File exists`,
);

const HELD_BACK_ROWS: ReadonlyArray<HeldBackRow> = [
  ...narrowingRows('a held pattern lock', [lockedPatterns]).map(PATTERNS_LOCKED),
  ...narrowingRows('both locks held', [lockedPatterns, lockedIndex]).map(PATTERNS_LOCKED),
  PATTERNS_LOCKED(
    namedRow('set', { patterns: ['/d/'], cone: false }, 'a held pattern lock', [lockedPatterns]),
  ),
  ...narrowingRows('a held index lock', [lockedIndex]).map(
    heldBack({ code: 'RESOURCE_LOCKED', resource: 'index' }, "index.lock': File exists"),
  ),
  heldBack(
    { code: 'FILE_EXISTS' },
    'failed to create directory for sparse-checkout file',
  )(namedRow('set', { patterns: ['d'], cone: true }, 'a file at info', [patternDirectoryIsFile])),
];

const READ_ONLY_ROWS: ReadonlyArray<HeldBackRow> = [
  ...narrowingRows('a read-only info', [patternDirectoryAt(READ_ONLY_DIRECTORY)]),
  ...narrowingRows('a read-only info and a held index lock', [
    lockedIndex,
    patternDirectoryAt(READ_ONLY_DIRECTORY),
  ]),
]
  .map((row) => ({ ...row, after: patternDirectoryAt(WRITABLE_DIRECTORY) }))
  .map(heldBack({ code: 'PERMISSION_DENIED' }, `${PATTERN_LOCK}': Permission denied`));

/** What git refuses before it asks for the lock. */
const BEFORE_THE_LOCK_ROWS: ReadonlyArray<RefusedRow> = [
  ...refusedCase('tracked-path')({
    patterns: ['d/x'],
    over: 'a held pattern lock',
    made: [lockedPatterns],
  }),
  ...refusedCase('outside-repository')({
    patterns: ['..'],
    over: 'a held pattern lock',
    made: [lockedPatterns],
  }),
  ...underBothVerbs({
    patterns: ['d'],
    over: 'a held pattern lock and an unreadable index',
    made: [lockedPatterns, garbageIndex],
  }).map(
    refusedAs({ code: 'INVALID_INDEX_HEADER', reason: 'file is shorter than the hash trailer' }),
  ),
  refusedAs(NO_PATTERN_FILE)(
    namedRow('add', { patterns: ['e'] }, 'an absent file and a held pattern lock', [
      ...DELETED_CONE,
      lockedPatterns,
    ]),
  ),
  refusedAs(NOT_A_CONE)(
    namedRow('add', { patterns: ['e'] }, 'a file that is not a cone and a held pattern lock', [
      ...NOT_CONE_FILE,
      lockedPatterns,
    ]),
  ),
];

/** Verbs that write no pattern file ask for no lock. */
const LOCK_FREE_ROWS: ReadonlyArray<TwinRow> = [
  { ...REAPPLY, states: [...CONE_ON_D, lockedPatterns] },
  {
    label: 'disable',
    states: [...CONE_ON_D, lockedPatterns],
    git: [['sparse-checkout', 'disable']],
    tsgit: (repo) => repo.sparseCheckout.disable(),
  },
  { ...LIST_ROW, states: [...CONE_ON_D, lockedPatterns] },
];

interface LinkShape {
  readonly leads: string;
  readonly made: Step;
  /** The file the link reaches on disk. */
  readonly target: (repo: string) => string;
}

const READABLE_LINKS: ReadonlyArray<LinkShape> = [
  { leads: 'a relative link', made: linkedPatterns, target: sharedPatternsOf },
  {
    leads: 'an absolute link',
    made: (repo) => patternFileLinked(repo, sharedPatternsOf(repo), sharedPatternsOf(repo)),
    target: sharedPatternsOf,
  },
  {
    leads: 'a link that leaves the repository',
    made: (repo) => patternFileLinked(repo, outsidePatternsOf(repo), outsidePatternsOf(repo)),
    target: outsidePatternsOf,
  },
  { leads: 'a linked info and a link to ../HEAD', made: linkedToDeepHead, target: deepHeadOf },
];

const DANGLING_LINK: LinkShape = {
  leads: 'a dangling link',
  made: (repo) => patternFileLinked(repo, sharedPatternsOf(repo), '../absent-patterns'),
  target: (repo) => path.join(repo, GIT_DIRECTORY, 'absent-patterns'),
};

const LINK_INTO_NO_DIRECTORY: LinkShape = {
  leads: 'a link into a missing directory',
  made: (repo) => patternFileLinked(repo, sharedPatternsOf(repo), '../absent/patterns'),
  target: (repo) => path.join(repo, GIT_DIRECTORY, 'absent', 'patterns'),
};

interface LinkedRow {
  readonly row: TwinRow;
  readonly target: LinkShape['target'];
}

/** `d` is in the cone already: what the verb does is delete the ignored file outside it. */
const linkedRow = (
  verb: ArgumentVerb,
  directory: string,
  { leads, made, target }: LinkShape,
): LinkedRow => ({
  row: namedRow(verb, { patterns: [directory] }, leads, [...CONE_ON_D, made]),
  target,
});

const WRITTEN_THROUGH_ROWS: ReadonlyArray<LinkedRow> = [
  ...[...READABLE_LINKS, DANGLING_LINK].map((shape) => linkedRow('set', 'd', shape)),
  ...READABLE_LINKS.map((shape) => linkedRow('add', 'nope', shape)),
];

const UNREADABLE_LINK_ROWS: ReadonlyArray<RefusedRow> = [DANGLING_LINK, LINK_INTO_NO_DIRECTORY].map(
  (shape) => refusedAs(NO_PATTERN_FILE)(linkedRow('add', 'd', shape).row),
);

/** Only the pattern file itself is asked whether it is a link. */
const LINKED_INFO_ROWS: ReadonlyArray<TwinRow> = [
  namedRow('set', { patterns: ['e'] }, 'a linked info', [...CONE_ON_D, linkedInfo]),
  namedRow('add', { patterns: ['e'] }, 'a linked info', [...CONE_ON_D, linkedInfo]),
];

const LINK_READER_STATES = [
  { over: 'a relative link', states: [...CONE_ON_D, linkedPatterns] },
  { over: 'a linked info and a link to ../HEAD', states: [...CONE_ON_D, linkedToDeepHead] },
  { over: 'a dangling link', states: [...CONE_ON_D, DANGLING_LINK.made] },
];

const LINK_READER_ROWS: ReadonlyArray<TwinRow> = LINK_READER_STATES.flatMap(({ over, states }) =>
  [{ ...REAPPLY, states }, { ...LIST_ROW, states }, ...sameCommitRows(states)].map((row) => ({
    ...row,
    label: `${row.label}, over ${over}`,
  })),
);

interface LinkedOutcome extends GitRun, TsgitRun {
  readonly gitState: TwinState;
  /** What git left in the file the link reaches. */
  readonly gitTarget: string | null;
  readonly tsgitRepo: string;
  readonly before: Readonly<Record<string, string>>;
  readonly after: Readonly<Record<string, string>>;
}

const contentOf = async (file: string): Promise<string | null> => {
  try {
    return await readFile(file, 'latin1');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

/** Every file with its bytes, every link with what it says and every directory, `.git` and the link's target included. */
const everythingOf = async (
  repo: string,
  target: string,
): Promise<Readonly<Record<string, string>>> => {
  const seen: Record<string, string> = { target: String(await contentOf(target)) };
  for (const entry of await readdir(repo, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(repo, file);
    if (entry.isDirectory()) seen[name] = 'directory';
    else if (entry.isSymbolicLink()) seen[name] = `link to ${await readlink(file)}`;
    else seen[name] = await readFile(file, 'latin1');
  }
  return seen;
};

const runLinked = async (
  { make }: TwinRunner,
  { row, target }: LinkedRow,
): Promise<LinkedOutcome> => {
  const { gitRepo, tsgitRepo } = await make(row);
  const before = await everythingOf(tsgitRepo, target(tsgitRepo));
  return {
    ...runGitSteps(gitRepo, row.git),
    ...(await runTsgit(tsgitRepo, row)),
    gitState: await stateOf(gitRepo),
    gitTarget: await contentOf(target(gitRepo)),
    tsgitRepo,
    before,
    after: await everythingOf(tsgitRepo, target(tsgitRepo)),
  };
};

/** tsgit names the link and leaves every byte and every name of the repository. */
const expectLinkRefused = ({ refusal, tsgitRepo, before, after }: LinkedOutcome): void => {
  expect(refusal).toEqual({
    code: 'PERMISSION_DENIED',
    path: path.join(tsgitRepo, GIT_DIRECTORY, PATTERN_FILE),
  });
  expect(after).toEqual(before);
};

const holdsLog = (disk: Readonly<Record<string, string>>): boolean =>
  Object.hasOwn(disk, path.normalize(KEPT_LOG));

const labelledHeldBack = (rows: ReadonlyArray<HeldBackRow>) =>
  rows.map((held) => [held.row.label, held] as const);

const labelledRefusals = (rows: ReadonlyArray<RefusedRow>) =>
  rows.map((refused) => [refused.row.label, refused] as const);

type JudgedFault = Exclude<DirectoryFault, 'nul-byte'>;

/** The words of git's message that tell one fault from the others; no git argument holds a NUL. */
const FAULT_MESSAGES: Readonly<Record<JudgedFault, (directory: string) => string>> = {
  'leading-slash': () => '(no leading slash)',
  'leading-exclamation-mark': () => "starts with a '!'",
  'glob-character': () => "any of '*?[]",
  'tracked-path': (directory) => `'${directory}' is not a directory`,
  'outside-repository': (directory) => `could not normalize path ${directory}\n`,
};

/** What git says where tsgit throws `refusal`. */
const gitMessageOf = (refusal: TsgitErrorData): string => {
  if (refusal.code === 'SPARSE_DIRECTORY_INVALID') {
    return FAULT_MESSAGES[refusal.reason as JudgedFault](refusal.directory);
  }
  if (refusal.code === 'SPARSE_PATTERNS_UNUSABLE') {
    return refusal.reason === 'absent'
      ? 'unable to load existing sparse-checkout patterns'
      : 'existing sparse-checkout patterns do not use cone mode';
  }
  if (refusal.code === 'INVALID_INDEX_HEADER') return 'index file smaller than expected';
  throw new Error(`no message of git is known for ${refusal.code}`);
};

/** The refusal twin of `expectSameEnd`: git dies and tsgit throws for one cause, and both leave the same state. */
const expectSameRefusal = (outcome: TwinOutcome, refusal: TsgitErrorData): void => {
  expect(outcome.gitExit).toBe(FATAL_EXIT);
  expect(outcome.gitStderr).toContain(gitMessageOf(refusal));
  expect(outcome.refusal).toEqual(refusal);
  expect(outcome.tsgitState).toEqual(outcome.gitState);
};

const expectHeldBack = (outcome: TwinOutcome, { refusal, gitSays }: HeldBackRow): void => {
  expect(outcome.gitExit).toBe(FATAL_EXIT);
  expect(outcome.gitStderr).toContain(gitSays);
  expect(outcome.refusal).toMatchObject(refusal);
  expect(outcome.tsgitState).toEqual(outcome.gitState);
};

const logSurvives = (outcome: TwinOutcome): boolean => holdsLog(outcome.tsgitState.disk);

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

  describe('Given core.ignorecase and a parent line in another case than its directory', () => {
    describe.each(labelled(FOLDED_PARENT_ROWS))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both read a cone and end in the same state',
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

  describe('Given a cone file that escapes a line end inside a name', () => {
    describe.each(labelled(LINE_END_ROWS))('When git and tsgit run %s', (_label, row) => {
      it.runIf(runsHere(row))(
        'Then both keep that directory and the ignored file in it',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
          expect(Object.keys(result.tsgitState.disk).some((name) => name.endsWith('i.log'))).toBe(
            true,
          );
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

  describe.skipIf(!POSIX)('Given a pattern that names a directory with a control character', () => {
    describe.each(CONTROL_NAME_ROWS.map((control) => [control.row.label, control] as const))(
      'When git and tsgit run %s',
      (_label, { row, tracked, kept }) => {
        it(
          'Then both keep that directory alone',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameEnd(result);
            const files = Object.keys(result.tsgitState.disk);
            expect(files.filter((name) => tracked.includes(name))).toEqual([kept]);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given an ignore file in CRLF and an ignored file outside the cone', () => {
    describe.each(labelled([CRLF_IGNORE_ROW]))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both remove the directory of that file',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
          expect(Object.keys(result.tsgitState.disk)).not.toContain('e');
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('the arguments of a cone verb beside git', () => {
  let twins: TwinRunner;

  beforeAll(async () => {
    twins = await createTwinRunner();
  }, TWIN_TIMEOUT_MS);

  afterAll(async () => {
    await twins.dispose();
  });

  describe('Given an argument that names no directory', () => {
    describe.each(labelledRefusals(ARGUMENT_FAULTS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it.runIf(runsHere(row))(
          'Then both refuse it, and the ignored file outside the cone survives',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
            expect(logSurvives(result)).toBe(true);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given two arguments, one or both at fault', () => {
    describe.each(labelledRefusals(PAIR_FAULTS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it.runIf(runsHere(row))(
          'Then both refuse it, and the ignored file outside the cone survives',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
            expect(logSurvives(result)).toBe(true);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given each starting mode with the checks in force', () => {
    describe.each(labelledRefusals(CHECKED_MODE_ROWS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it.runIf(runsHere(row))(
          'Then both refuse it and leave the same state',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given pattern mode, where nothing is checked', () => {
    describe.each(labelled(PATTERN_MODE_ROWS))('When git and tsgit run %s', (_label, row) => {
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

  describe('Given the checks skipped', () => {
    describe.each(labelled(SKIPPED_ROWS))('When git and tsgit run %s', (_label, row) => {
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

  describe('Given an argument git resolves before it writes it', () => {
    describe.each(labelled(RESOLVED_ROWS))('When git and tsgit run %s', (_label, row) => {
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

  describe('Given no argument', () => {
    describe.each(labelled(NO_ARGUMENT_ROWS))('When git and tsgit run %s', (_label, row) => {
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

  describe('Given an argument that is no entry at stage 0', () => {
    describe.each(
      labelled(UNTRACKED_ARGUMENTS.flatMap((argumentCase) => underBothVerbs(argumentCase))),
    )('When git and tsgit run %s', (_label, row) => {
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

  describe('Given an index at fault or absent', () => {
    describe.each(labelledRefusals(ORDER_ROWS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it.runIf(runsHere(row))(
          'Then both refuse it for the same cause and leave the same state',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given a lock or a right that is missing', () => {
    describe.each(labelledHeldBack(HELD_BACK_ROWS))('When git and tsgit run %s', (_label, held) => {
      it(
        'Then both refuse it, and the ignored file outside the cone survives',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(held.row);

          // Assert
          expectHeldBack(result, held);
          expect(logSurvives(result)).toBe(true);
        },
        TWIN_TIMEOUT_MS,
      );
    });

    describe.each(labelledHeldBack(READ_ONLY_ROWS))('When git and tsgit run %s', (_label, held) => {
      it.runIf(RIGHTS_ENFORCED)(
        'Then both refuse it, and the ignored file outside the cone survives',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(held.row);

          // Assert
          expectHeldBack(result, held);
          expect(logSurvives(result)).toBe(true);
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });

  describe('Given a held pattern lock and another fault', () => {
    describe.each(labelledRefusals(BEFORE_THE_LOCK_ROWS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it(
          'Then both refuse it for the other fault and leave the lock',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given a held pattern lock and a verb that writes no pattern', () => {
    describe.each(labelled(LOCK_FREE_ROWS))('When git and tsgit run %s', (_label, row) => {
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

  describe('Given a pattern file that is a symbolic link', () => {
    describe.each(WRITTEN_THROUGH_ROWS.map((linked) => [linked.row.label, linked] as const))(
      'When git and tsgit run %s',
      (_label, linked) => {
        it.runIf(POSIX)(
          'Then git writes through the link, and tsgit refuses with everything untouched',
          async () => {
            // Arrange
            const sut = runLinked;

            // Act
            const result = await sut(twins, linked);

            // Assert
            expect(result.gitExit).toBe(0);
            expect(result.gitState.patternLink).not.toBeNull();
            expect(result.gitTarget).toContain('/d/\n');
            expect(holdsLog(result.gitState.disk)).toBe(false);
            expectLinkRefused(result);
            expect(holdsLog(result.after)).toBe(true);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );

    describe('When git and tsgit run set over a link into a missing directory', () => {
      it.runIf(POSIX)(
        'Then git cannot make its lock, and both leave everything untouched',
        async () => {
          // Arrange
          const sut = runLinked;

          // Act
          const result = await sut(twins, linkedRow('set', 'd', LINK_INTO_NO_DIRECTORY));

          // Assert
          expect(result.gitExit).toBe(FATAL_EXIT);
          expect(result.gitStderr).toContain(`${PATTERN_LOCK}': No such file or directory`);
          expect(result.gitTarget).toBeNull();
          expect(holdsLog(result.gitState.disk)).toBe(true);
          expectLinkRefused(result);
          expect(holdsLog(result.after)).toBe(true);
        },
        TWIN_TIMEOUT_MS,
      );
    });

    describe.each(labelledRefusals(UNREADABLE_LINK_ROWS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it.runIf(POSIX)(
          'Then both refuse the patterns they cannot read and leave the same state',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
            expect(logSurvives(result)).toBe(true);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );

    describe.each(labelled(LINK_READER_ROWS))('When git and tsgit run %s', (_label, row) => {
      it.runIf(POSIX)(
        'Then both read through the link and end in the same state',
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

  describe('Given an info directory that is a symbolic link', () => {
    describe.each(labelled(LINKED_INFO_ROWS))('When git and tsgit run %s', (_label, row) => {
      it.runIf(POSIX)(
        'Then both write the pattern file in it and end in the same state',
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

  describe('Given a pattern file add cannot extend', () => {
    describe.each(labelledRefusals(PATTERN_FILE_ROWS))(
      'When git and tsgit run %s',
      (_label, { row, refusal }) => {
        it.runIf(runsHere(row))(
          'Then both refuse it and leave the same state',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameRefusal(result, refusal);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });
});

describe.skipIf(!GIT_AVAILABLE)('a cone git wrote for a name that holds a bracket', () => {
  let twins: TwinRunner;

  beforeAll(async () => {
    twins = await createTwinRunner({ tracked: [BRACKET_FILE], editedAhead: [BRACKET_FILE] });
  }, TWIN_TIMEOUT_MS);

  afterAll(async () => {
    await twins.dispose();
  });

  describe('Given the work tree narrowed to that directory', () => {
    describe.each(labelled(BRACKET_ROWS))('When git and tsgit run %s', (_label, row) => {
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
});

/** Each name git writes with care, beside a directory the same text would match as a glob. */
const SPECIAL_NAMES: ReadonlyArray<readonly [name: string, decoy: string]> = [
  ['d*', 'dd'],
  ['s*r', 'star'],
  ['q?', 'qq'],
  ['b[1]', 'b1'],
  ['c]', 'c'],
  ['w\\s', 'ws'],
  ['!bang', 'bang'],
];
/** Windows refuses these in a file name; a bracket and an exclamation mark are legal there. */
const isNameHere = (name: string): boolean => POSIX || !/[*?\\]/.test(name);
const SPECIAL_NAMES_HERE = SPECIAL_NAMES.filter(([name]) => isNameHere(name));
const SPECIAL_FILES = SPECIAL_NAMES_HERE.flat().map((directory) => `${directory}/f`);

/** The row, then `reapply` and `list`: what was written is read back as the same cone. */
const thenListed = (row: TwinRow): TwinRow => {
  const reapplied = thenReapply(row);
  return {
    ...reapplied,
    label: `${reapplied.label} and list`,
    git: [...reapplied.git, ...LIST_ROW.git],
    tsgit: async (repo) => {
      await reapplied.tsgit(repo);
      return repo.sparseCheckout.list();
    },
  };
};

const SPECIAL_ROWS = SPECIAL_NAMES_HERE.flatMap(([name]) =>
  underBothVerbs({ patterns: [name] }, { skipChecks: true }),
).map(thenListed);

describe.skipIf(!GIT_AVAILABLE)('a cone of a name that reads as a pattern', () => {
  let twins: TwinRunner;

  beforeAll(async () => {
    twins = await createTwinRunner({ tracked: SPECIAL_FILES });
  }, TWIN_TIMEOUT_MS);

  afterAll(async () => {
    await twins.dispose();
  });

  describe('Given the checks skipped and that directory tracked', () => {
    describe.each(labelled(SPECIAL_ROWS))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both keep that directory, write it escaped and list it plain',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
          expect(result.answer).toEqual({ cone: true, patterns: printedLines(result.gitStdout) });
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('the shapes of a pattern file beside git', () => {
  let twins: TwinRunner;

  beforeAll(async () => {
    twins = await createTwinRunner({
      tracked: SHAPE_TRACKED,
      editedAhead: [THIRD_LEVEL_FILE],
    });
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

  describe('Given a pattern file that is no cone', () => {
    describe.each(labelled(SET_OVER_FILE_ROWS))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both replace it and end in the same state',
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

  describe('Given a cone file that names a third-level directory and no parent', () => {
    describe.each(labelled(THIRD_LEVEL_ROWS))('When git and tsgit run %s', (_label, row) => {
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

  describe('Given cone mode and a file git reads as patterns', () => {
    describe.each(labelledShapes(READ_AS_PATTERNS))(
      'When each verb meets the shape: %s',
      (_label, shape) => {
        it(
          'Then tsgit lists, keeps and writes what git does, and refuses to add',
          async () => {
            // Arrange
            const sut = runShape;

            // Act
            const result = await sut(twins.run, shape);

            // Assert
            expect(result.tsgit).toEqual(result.git);
            expect(result.git.map((end) => end.refused)).toEqual(
              shape.verbs.map((verb) => ADDING_VERBS.includes(verb)),
            );
            expect(result.refusals).toEqual({ 'add e': NOT_A_CONE, add: NOT_A_CONE });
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
