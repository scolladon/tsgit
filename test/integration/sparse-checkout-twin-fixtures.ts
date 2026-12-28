/**
 * Twin fixture of the sparse-checkout interop files: one seed repository is built once by real
 * git, copied twice, and a state is applied to both copies. git drives one copy and tsgit the
 * other, then the work tree, the index, the refs and the state files are compared.
 */
import { writeFileSync } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { TsgitError, type TsgitErrorData } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { runGit, runGitEnv } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { diskOf, gitIn, tryGitIn } from './skip-worktree-uptodate-fixtures.js';
import { EPOCH } from './virtual-base-fixtures.js';

const GIT_DIRECTORY = '.git';
const OTHER_FILE = 'other/o2';
const DRIFT_DATE = new Date('2020-01-01T00:00:00Z');
const SETTLE_AGE_MS = 10_000;
const CONE_NARROWED = '/*\n!/*/\n/dir/\n';
const NON_CONE_NARROWED = '/dir/\n';
const CONE_WIDENED = '/*\n!/*/\n/dir/\n/other/\n';
const FORGE_ATTEMPTS = 5;
const FORGE_LATEST_MS_IN_SECOND = 600;
const MS_PER_SECOND = 1000;
const EDITOR_OFF = ['-c', 'core.editor=true'] as const;

export type MarkerState =
  | 'none'
  | 'stashApplied'
  | 'narrowedStashApplied'
  | 'cherryPicked'
  | 'reverted'
  | 'merged'
  | 'rebased'
  | 'sequence'
  | 'applyRebased'
  | 'mailbox'
  | 'autostashMerged'
  | 'mergedResolved'
  | 'cherryPickedResolved';

export type SeedName =
  | 'full'
  | 'wide'
  | 'nonConeWide'
  | 'narrow'
  | 'nonConeNarrow'
  | 'deepNarrow'
  | 'wideBranch'
  | 'deepFull'
  | 'deepWide'
  | 'deepNonConeWide'
  | 'deepNarrowAssumeUnchanged'
  | 'deepNonConeNarrowAssumeUnchanged'
  | 'writers'
  | `marker:${MarkerState}`;

export type Baseline = 'settled' | 'drifted';
type Step = (repo: string) => Promise<void>;

export interface TwinCommand {
  /** The label of the command in a row title. */
  readonly label: string;
  /** The arguments after `git -C <repo>`. */
  readonly git: ReadonlyArray<string>;
  readonly tsgit: (repo: Repository) => Promise<unknown>;
  /** Written to `.git/info/sparse-checkout` in both twins before the command runs. */
  readonly patternFile?: string;
}

export interface TwinRow {
  readonly label: string;
  readonly seed: SeedName;
  readonly baseline: Baseline;
  readonly states: ReadonlyArray<StateName>;
  readonly command: TwinCommand;
  readonly posixOnly: boolean;
}

export type TsgitOutcome =
  | { readonly kind: 'resolved'; readonly value: unknown }
  | { readonly kind: 'refused'; readonly data: TsgitErrorData };

export interface TwinRun {
  readonly gitRepo: string;
  readonly tsgitRepo: string;
  readonly git: { readonly exitCode: number; readonly stderr: string };
  readonly tsgit: TsgitOutcome;
}

export interface SeedCache {
  readonly run: (row: TwinRow) => Promise<TwinRun>;
  readonly dispose: () => Promise<void>;
}

const write = async (repo: string, name: string, body: string): Promise<void> => {
  await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
  await writeFile(path.join(repo, name), body);
};

const refresh = (repo: string): void => {
  const refreshed = tryGitIn(repo, ['update-index', '-q', '--refresh']);
  if (refreshed.exitCode > 1) throw new Error(refreshed.stderr);
};

const workFiles = async (repo: string): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(repo, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(repo, path.join(entry.parentPath, entry.name)))
    .filter((name) => name.split(path.sep)[0] !== GIT_DIRECTORY);
};

const touchAll = async (repo: string, when: Date): Promise<void> => {
  for (const name of await workFiles(repo)) await utimes(path.join(repo, name), when, when);
};

/** Every work file ten seconds old, refreshed, the index dated now: no entry is racy. */
const settleFresh = async (repo: string): Promise<void> => {
  await touchAll(repo, new Date(Date.now() - SETTLE_AGE_MS));
  refresh(repo);
  const now = new Date();
  await utimes(path.join(repo, GIT_DIRECTORY, 'index'), now, now);
};

const initRepository = (repo: string): void => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
};

const commitAll = (repo: string, message: string): void => {
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', message]);
};

const buildFull = async (repo: string): Promise<void> => {
  initRepository(repo);
  await write(repo, 'keep', 'k\n');
  await write(repo, 'dir/d', 'd\n');
  await write(repo, OTHER_FILE, 'o2\n');
  commitAll(repo, 'base');
};

const buildSparse =
  (...args: ReadonlyArray<string>): Step =>
  async (repo) => {
    await buildFull(repo);
    gitIn(repo, ['sparse-checkout', ...args]);
  };

const DEEP_FILE = 'deep/sub/f';

const buildDeepFull = async (repo: string): Promise<void> => {
  await buildFull(repo);
  await write(repo, DEEP_FILE, 'f\n');
  commitAll(repo, 'deep');
};

const buildDeep =
  (...steps: ReadonlyArray<ReadonlyArray<string>>): Step =>
  async (repo) => {
    await buildDeepFull(repo);
    for (const args of steps) gitIn(repo, [...args]);
  };

const ASSUME_OTHER = ['update-index', '--assume-unchanged', OTHER_FILE];

const buildWriters: Step = async (repo) => {
  initRepository(repo);
  await write(repo, 'keep', 'k\n');
  await write(repo, 'dir/d', 'd\n');
  await write(repo, OTHER_FILE, 'o2\n');
  commitAll(repo, 'base');
  gitIn(repo, ['branch', 'cf']);
  await write(repo, 'keep', 'm\n');
  commitAll(repo, 'm');
  gitIn(repo, ['checkout', '-qb', 'ff']);
  await write(repo, 'dir/d', 'd2\n');
  commitAll(repo, 'ff');
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['checkout', '-q', 'cf']);
  await write(repo, 'keep', 'c\n');
  commitAll(repo, 'c');
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['config', 'core.sparseCheckout', 'true']);
  gitIn(repo, ['config', 'core.sparseCheckoutCone', 'true']);
};

const buildWideBranch: Step = async (repo) => {
  await buildFull(repo);
  gitIn(repo, ['checkout', '-qb', 'ff']);
  await write(repo, 'f', 'f\n');
  commitAll(repo, 'ff');
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['sparse-checkout', 'set', 'dir', 'other']);
};

const buildMarkerBase: Step = async (repo) => {
  initRepository(repo);
  await write(repo, 'keep', 'k\n');
  await write(repo, 'c', 'base\n');
  await write(repo, 'dir/d', 'd\n');
  await write(repo, OTHER_FILE, 'o2\n');
  commitAll(repo, 'base');
  gitIn(repo, ['branch', 'base']);
  await commitOn(repo, 'u3', 'n', 'n\n');
  await commitOn(repo, 'x', 'c', 'x\n');
  await write(repo, 'c', 'stash\n');
  gitIn(repo, ['stash', 'push', '-q']);
  await write(repo, 'c', 'main\n');
  commitAll(repo, 'main');
  await write(repo, 'c', 'main2\n');
  commitAll(repo, 'main2');
};

/** A branch off `base` with one file changed, then back on main. */
const commitOn = async (
  repo: string,
  branch: string,
  name: string,
  body: string,
): Promise<void> => {
  gitIn(repo, ['checkout', '-qb', branch, 'base']);
  await write(repo, name, body);
  commitAll(repo, branch);
  gitIn(repo, ['checkout', '-q', 'main']);
};

const lenient = (repo: string, ...args: ReadonlyArray<string>): void => {
  tryGitIn(repo, [...EDITOR_OFF, ...args]);
};

const applyMailbox = (repo: string): void => {
  const mailbox = `${repo}.patch`;
  const patch = gitIn(repo, ['format-patch', '-1', 'x', '--stdout']);
  writeFileSync(mailbox, patch);
  lenient(repo, 'am', '-3', mailbox);
};

const MARKER_COMMANDS: Readonly<Record<MarkerState, (repo: string) => void>> = {
  none: () => undefined,
  stashApplied: (repo) => lenient(repo, 'stash', 'apply'),
  narrowedStashApplied: (repo) => {
    gitIn(repo, ['sparse-checkout', 'set', 'dir']);
    lenient(repo, 'stash', 'apply');
  },
  cherryPicked: (repo) => lenient(repo, 'cherry-pick', 'x'),
  reverted: (repo) => lenient(repo, 'revert', '--no-edit', 'HEAD~1'),
  merged: (repo) => lenient(repo, 'merge', '--no-edit', 'x'),
  rebased: (repo) => {
    gitIn(repo, ['checkout', '-q', 'x']);
    lenient(repo, 'rebase', 'main');
  },
  sequence: (repo) => lenient(repo, 'cherry-pick', 'x', 'u3'),
  applyRebased: (repo) => {
    gitIn(repo, ['checkout', '-q', 'x']);
    lenient(repo, 'rebase', '--apply', 'main');
  },
  mailbox: applyMailbox,
  autostashMerged: (repo) => {
    writeFileSync(path.join(repo, 'keep'), 'dirty\n');
    lenient(repo, 'merge', '--autostash', '--no-edit', 'x');
  },
  mergedResolved: (repo) => {
    lenient(repo, 'merge', '--no-edit', 'x');
    gitIn(repo, ['checkout', 'HEAD', '--', 'c']);
  },
  cherryPickedResolved: (repo) => {
    lenient(repo, 'cherry-pick', 'x');
    gitIn(repo, ['checkout', 'HEAD', '--', 'c']);
  },
};

const PLAIN_SEEDS: ReadonlyMap<string, Step> = new Map<string, Step>([
  ['full', buildFull],
  ['wide', buildSparse('set', 'dir', 'other')],
  ['nonConeWide', buildSparse('set', '--no-cone', '/dir/', '/other/')],
  ['narrow', buildSparse('set', 'dir')],
  ['nonConeNarrow', buildSparse('set', '--no-cone', '/dir/')],
  ['deepNarrow', buildDeep(['sparse-checkout', 'set', 'dir'])],
  ['wideBranch', buildWideBranch],
  ['deepFull', buildDeepFull],
  ['deepWide', buildDeep(['sparse-checkout', 'set', 'dir', 'other', 'deep'])],
  [
    'deepNonConeWide',
    buildDeep(['sparse-checkout', 'set', '--no-cone', '/dir/', '/other/', '/deep/']),
  ],
  ['deepNarrowAssumeUnchanged', buildDeep(ASSUME_OTHER, ['sparse-checkout', 'set', 'dir'])],
  [
    'deepNonConeNarrowAssumeUnchanged',
    buildDeep(ASSUME_OTHER, ['sparse-checkout', 'set', '--no-cone', '/dir/']),
  ],
  ['writers', buildWriters],
]);

const MARKER_PREFIX = 'marker:';

const isMarkerState = (name: string): name is MarkerState => name in MARKER_COMMANDS;

const buildMarkerSeed = async (repo: string, name: string): Promise<void> => {
  const state = name.slice(MARKER_PREFIX.length);
  if (!isMarkerState(state)) throw new Error(`unknown marker state ${state}`);
  await buildMarkerBase(repo);
  MARKER_COMMANDS[state](repo);
};

const buildSeed = async (repo: string, name: SeedName): Promise<void> => {
  const plain = PLAIN_SEEDS.get(name);
  if (plain) return plain(repo);
  return buildMarkerSeed(repo, name);
};

const otherFile = (repo: string): string => path.join(repo, OTHER_FILE);

const touchOther: Step = (repo) => utimes(otherFile(repo), DRIFT_DATE, DRIFT_DATE);

const stage = (repo: string): void => {
  gitIn(repo, ['add', OTHER_FILE]);
};

const startEarlyInASecond = async (): Promise<void> => {
  const msInSecond = Date.now() % MS_PER_SECOND;
  if (msInSecond <= FORGE_LATEST_MS_IN_SECOND) return;
  await new Promise((resolve) => setTimeout(resolve, MS_PER_SECOND - msInSecond));
};

const recordedCtimeSecond = (repo: string): number => {
  const debug = gitIn(repo, ['ls-files', '--debug', '--', OTHER_FILE]);
  const match = /ctime: (\d+):/.exec(debug);
  if (!match?.[1]) throw new Error(`${OTHER_FILE}: no recorded ctime in ${debug}`);
  return Number(match[1]);
};

/** Other bytes under the recorded size, mtime and ctime second: only the content tells them apart. */
const forgeOnce: Step = async (repo) => {
  await write(repo, OTHER_FILE, 'o2\n');
  await touchOther(repo);
  refresh(repo);
  await write(repo, OTHER_FILE, 'O2\n');
  await touchOther(repo);
};

const forgeUnderRecordedStat: Step = async (repo) => {
  for (let attempt = 0; attempt < FORGE_ATTEMPTS; attempt += 1) {
    await startEarlyInASecond();
    await forgeOnce(repo);
    const ctimeMs = (await lstat(otherFile(repo))).ctimeMs;
    if (recordedCtimeSecond(repo) === Math.floor(ctimeMs / MS_PER_SECOND)) return;
  }
  throw new Error(`${OTHER_FILE}: rewrite left the second of its refresh ${FORGE_ATTEMPTS} times`);
};

const forgeMinimal: Step = async (repo) => {
  gitIn(repo, ['config', 'core.trustctime', 'false']);
  gitIn(repo, ['config', 'core.checkStat', 'minimal']);
  await forgeOnce(repo);
};

const noChange: Step = async () => undefined;

const assumeUnchanged = (repo: string, name: string): void => {
  gitIn(repo, ['update-index', '--assume-unchanged', name]);
};

const intentToAdd = async (repo: string, name: string): Promise<void> => {
  await write(repo, name, 'n\n');
  gitIn(repo, ['add', '-N', name]);
};

const EXCLUDE_FILE = '.git/info/exclude';
const LOG_AND_IGNORED_DIRECTORY = '*.log\nig/\n';
const NESTED_TEMPLATE = 'nested-template';
const STORE = 'store';
const nestedTemplates = new Map<string, Promise<string>>();

const buildNestedTemplate = async (directory: string): Promise<string> => {
  initRepository(directory);
  await write(directory, 'z', 'z\n');
  commitAll(directory, 'n');
  return directory;
};

/** One nested repository per scratch root, built by git once: each copy would otherwise get its own .git bytes. */
const nestedTemplateOf = (root: string): Promise<string> => {
  const known = nestedTemplates.get(root);
  if (known) return known;
  const built = buildNestedTemplate(path.join(root, NESTED_TEMPLATE));
  nestedTemplates.set(root, built);
  return built;
};

const nestRepository = async (repo: string, at: string): Promise<void> => {
  const template = await nestedTemplateOf(path.dirname(repo));
  await cp(template, path.join(repo, at), { recursive: true });
};

const makeDirectory = async (repo: string, name: string): Promise<void> => {
  await mkdir(path.join(repo, name), { recursive: true });
};

const exclude = (repo: string, rules: string): Promise<void> => write(repo, EXCLUDE_FILE, rules);

const flagAbsent = async (repo: string, name: string): Promise<void> => {
  gitIn(repo, ['update-index', '--skip-worktree', name]);
  await rm(path.join(repo, name));
};

const makeUnmerged = async (repo: string): Promise<void> => {
  const id = gitIn(repo, ['rev-parse', ':keep']).trim();
  const input = [`0 ${id} 0\tkeep`, `100644 ${id} 1\tkeep`, `100644 ${id} 2\tkeep`, ''].join('\n');
  runGit(['-C', repo, 'update-index', '--index-info'], { input, env: runGitEnv() });
};

const trackIgnoreRule: Step = async (repo) => {
  await write(repo, 'other/.gitignore', '*.tmp\n');
  commitAll(repo, 'gi');
  await write(repo, 'other/z.tmp', 't\n');
};

/** The directory `name` becomes a link to an untracked store holding `kept`. */
const linkToStore = async (
  repo: string,
  name: string,
  kept: ReadonlyArray<string>,
): Promise<void> => {
  await rm(path.join(repo, name), { recursive: true, force: true });
  for (const file of kept) await write(repo, path.join(STORE, file), 'k\n');
  await symlink(STORE, path.join(repo, name));
};

/** `sparse.expectFilesOutsideOfPatterns` on, and `other/o2` flagged skip-worktree where it stands. */
const expectFlagged: Step = async (repo) => {
  gitIn(repo, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
  gitIn(repo, ['update-index', '--skip-worktree', OTHER_FILE]);
};

/** The narrowed seed already flags `other/o2`: only the setting and a file standing in its place. */
const expectNarrowedFile =
  (body: string): Step =>
  async (repo) => {
    gitIn(repo, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
    await write(repo, OTHER_FILE, body);
  };

const flagOtherByHand: Step = (repo) => {
  gitIn(repo, ['update-index', '--skip-worktree', OTHER_FILE]);
  return Promise.resolve();
};

const configured = (repo: string, key: string, value: string): Promise<void> => {
  gitIn(repo, ['config', key, value]);
  return Promise.resolve();
};

/** A directory holding an untracked file stands where the flagged `other/o2` is tracked. */
const directoryAtFlagged =
  (flag: Step): Step =>
  async (repo) => {
    await flag(repo);
    await rm(otherFile(repo));
    await write(repo, `${OTHER_FILE}/u`, 'u\n');
  };

/** The bit set by hand on a present file, then the file edited in place. */
const flaggedThen =
  (edit: Step): Step =>
  async (repo) => {
    await flagOtherByHand(repo);
    await edit(repo);
  };

/** Same size and same whole-second mtime as the recorded file, under the minimal stat check. */
const flaggedForged: Step = async (repo) => {
  gitIn(repo, ['config', 'core.checkStat', 'minimal']);
  await flagOtherByHand(repo);
  const { atime, mtime } = await lstat(otherFile(repo));
  await write(repo, OTHER_FILE, 'O2\n');
  await utimes(otherFile(repo), atime, mtime);
};

const flaggedInside: Step = async (repo) => {
  gitIn(repo, ['update-index', '--skip-worktree', 'dir/d']);
  await write(repo, 'dir/d', 'modified\n');
};

export const STATES = {
  fresh: noChange,
  handFlagged: flagOtherByHand,
  handFlaggedTouched: flaggedThen(touchOther),
  handFlaggedRewritten: flaggedThen((repo) => write(repo, OTHER_FILE, 'o2\n')),
  handFlaggedModified: flaggedThen((repo) => write(repo, OTHER_FILE, 'modified\n')),
  handFlaggedForged: flaggedForged,
  handFlaggedInside: flaggedInside,
  racy: async (repo) => {
    await write(repo, OTHER_FILE, 'o2\n');
    refresh(repo);
    const { mtime } = await lstat(otherFile(repo));
    await utimes(path.join(repo, GIT_DIRECTORY, 'index'), mtime, mtime);
  },
  modified: (repo) => write(repo, OTHER_FILE, 'mod\n'),
  staged: async (repo) => {
    await write(repo, OTHER_FILE, 'st\n');
    stage(repo);
  },
  assumeUnchangedModified: async (repo) => {
    gitIn(repo, ['update-index', '--assume-unchanged', OTHER_FILE]);
    await write(repo, OTHER_FILE, 'mod\n');
  },
  touchedThenStatus: async (repo) => {
    await touchOther(repo);
    gitIn(repo, ['status', '--porcelain']);
  },
  skipWorktreeAbsent: async (repo) => {
    gitIn(repo, ['update-index', '--skip-worktree', OTHER_FILE]);
    await rm(otherFile(repo));
  },
  untrackedOtherBytes: (repo) => write(repo, OTHER_FILE, 'u\n'),
  untrackedSameBytes: (repo) => write(repo, OTHER_FILE, 'o2\n'),
  untrackedSameBytesTouched: async (repo) => {
    await write(repo, OTHER_FILE, 'o2\n');
    await touchOther(repo);
  },
  touched: touchOther,
  rewritten: (repo) => write(repo, OTHER_FILE, 'o2\n'),
  madeExecutable: (repo) => chmod(otherFile(repo), 0o755),
  stagedTouched: async (repo) => {
    await write(repo, OTHER_FILE, 'st\n');
    stage(repo);
    await touchOther(repo);
  },
  assumeUnchangedTouched: async (repo) => {
    gitIn(repo, ['update-index', '--assume-unchanged', OTHER_FILE]);
    await touchOther(repo);
  },
  assumeUnchangedFresh: (repo) => {
    gitIn(repo, ASSUME_OTHER);
    return Promise.resolve();
  },
  intentToAdd: (repo) => intentToAdd(repo, 'other/n'),
  intentToAddDeleted: async (repo) => {
    await intentToAdd(repo, 'other/n');
    await rm(path.join(repo, 'other/n'));
  },
  assumeUnchangedStaying: async (repo) => assumeUnchanged(repo, 'dir/d'),
  assumeUnchangedStayingModified: async (repo) => {
    assumeUnchanged(repo, 'dir/d');
    await write(repo, 'dir/d', 'mod\n');
  },
  intentToAddStaying: (repo) => intentToAdd(repo, 'dir/n'),
  assumeUnchangedForged: async (repo) => {
    gitIn(repo, ASSUME_OTHER);
    await touchOther(repo);
    refresh(repo);
    await write(repo, OTHER_FILE, 'O2\n');
    await touchOther(repo);
  },
  deleted: (repo) => rm(otherFile(repo)),
  blockedByFile: async (repo) => {
    await rm(path.join(repo, 'other'), { recursive: true, force: true });
    await write(repo, 'other', 'b\n');
  },
  deepDeleted: (repo) => rm(path.join(repo, DEEP_FILE)),
  assumeUnchangedDeleted: async (repo) => {
    gitIn(repo, ASSUME_OTHER);
    await rm(otherFile(repo));
  },
  keepEdited: (repo) => write(repo, 'keep', 'e\n'),
  untrackedOther: (repo) => write(repo, 'other/u', 'u\n'),
  ignoredFile: async (repo) => {
    await exclude(repo, LOG_AND_IGNORED_DIRECTORY);
    await write(repo, 'other/x.log', 'x\n');
  },
  ignoredDirectory: async (repo) => {
    await exclude(repo, LOG_AND_IGNORED_DIRECTORY);
    await write(repo, 'other/ig/y', 'y\n');
  },
  emptySubdirectory: (repo) => makeDirectory(repo, 'other/e'),
  nestedRepository: (repo) => nestRepository(repo, 'other/nr'),
  ignoredNestedRepository: async (repo) => {
    await exclude(repo, `${LOG_AND_IGNORED_DIRECTORY}nr/\n`);
    await nestRepository(repo, 'other/nr');
  },
  deepSkipWorktreeAbsent: (repo) => flagAbsent(repo, DEEP_FILE),
  deepIgnored: async (repo) => {
    await exclude(repo, '*.log\n');
    await write(repo, 'deep/x.log', 'x\n');
  },
  rootEmpty: (repo) => makeDirectory(repo, 'zz'),
  unmerged: makeUnmerged,
  deepEmpty: (repo) => makeDirectory(repo, 'deep'),
  deepUntracked: (repo) => write(repo, 'deep/u', 'u\n'),
  deepIgnoredNested: async (repo) => {
    await exclude(repo, 'nr/\n');
    await nestRepository(repo, 'deep/nr');
  },
  deepIgnoredDirectory: async (repo) => {
    await exclude(repo, 'ig/\n');
    await write(repo, 'deep/ig/y', 'y\n');
  },
  trackedIgnore: trackIgnoreRule,
  untrackedLink: (repo) => symlink('nowhere', path.join(repo, 'other/l')),
  linkedOther: (repo) => linkToStore(repo, 'other', ['sub/g', 'h']),
  linkedParent: (repo) => linkToStore(repo, 'deep', ['sub/g', 'h']),
  linkedDangling: async (repo) => {
    await rm(path.join(repo, 'other'), { recursive: true });
    await symlink(STORE, path.join(repo, 'other'));
  },
  linkedFile: async (repo) => {
    await rm(path.join(repo, 'other'), { recursive: true });
    await write(repo, STORE, 'k\n');
    await symlink(STORE, path.join(repo, 'other'));
  },
  expectClean: expectFlagged,
  expectDrifted: async (repo) => {
    await expectFlagged(repo);
    await touchOther(repo);
  },
  expectModified: async (repo) => {
    await expectFlagged(repo);
    await write(repo, OTHER_FILE, 'mod\n');
  },
  expectUntracked: async (repo) => {
    await expectFlagged(repo);
    await write(repo, 'other/u', 'u\n');
  },
  caseFolded: (repo) => configured(repo, 'core.ignorecase', 'true'),
  caseExact: (repo) => configured(repo, 'core.ignorecase', 'false'),
  directoryAtOther: async (repo) => {
    await rm(otherFile(repo));
    await write(repo, `${OTHER_FILE}/u`, 'u\n');
  },
  expectDirectoryAt: directoryAtFlagged(expectFlagged),
  handFlaggedDirectoryAt: directoryAtFlagged(flagOtherByHand),
  expectNarrowedClean: expectNarrowedFile('o2\n'),
  expectNarrowedModified: expectNarrowedFile('mod\n'),
  forgedMinimal: forgeMinimal,
  forgedDefault: forgeUnderRecordedStat,
} as const satisfies Readonly<Record<string, Step>>;

export type StateName = keyof typeof STATES;

const command = (
  label: string,
  git: ReadonlyArray<string>,
  tsgit: TwinCommand['tsgit'],
  patternFile?: string,
): TwinCommand => ({ label, git, tsgit, ...(patternFile === undefined ? {} : { patternFile }) });

export const COMMANDS = {
  setCone: command('set dir', ['sparse-checkout', 'set', 'dir'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['dir'] }),
  ),
  setNonCone: command(
    'set --no-cone /dir/',
    ['sparse-checkout', 'set', '--no-cone', '/dir/'],
    (repo) => repo.sparseCheckout.set({ patterns: ['/dir/'], cone: false }),
  ),
  reapplyCone: command(
    'reapply, cone',
    ['sparse-checkout', 'reapply'],
    (repo) => repo.sparseCheckout.reapply({}),
    CONE_NARROWED,
  ),
  reapplyNonCone: command(
    'reapply, non-cone',
    ['sparse-checkout', 'reapply'],
    (repo) => repo.sparseCheckout.reapply({}),
    NON_CONE_NARROWED,
  ),
  reapplyWide: command(
    'reapply, widened',
    ['sparse-checkout', 'reapply'],
    (repo) => repo.sparseCheckout.reapply({}),
    CONE_WIDENED,
  ),
  addCone: command('add other', ['sparse-checkout', 'add', 'other'], (repo) =>
    repo.sparseCheckout.add({ patterns: ['other'] }),
  ),
  disable: command('disable', ['sparse-checkout', 'disable'], (repo) =>
    repo.sparseCheckout.disable({}),
  ),
  addNonCone: command('add /other/', ['sparse-checkout', 'add', '/other/'], (repo) =>
    repo.sparseCheckout.add({ patterns: ['/other/'] }),
  ),
  setWideNonCone: command(
    'set --no-cone /dir/ /other/',
    ['sparse-checkout', 'set', '--no-cone', '/dir/', '/other/'],
    (repo) => repo.sparseCheckout.set({ patterns: ['/dir/', '/other/'], cone: false }),
  ),
  reapplyWideNonCone: command(
    'reapply, non-cone widened',
    ['sparse-checkout', 'reapply'],
    (repo) => repo.sparseCheckout.reapply({}),
    '/dir/\n/other/\n',
  ),
  resetMixed: command(
    'reset --mixed',
    ['reset', '-q', '--mixed', 'HEAD'],
    (repo) => repo.reset({ mode: 'mixed', rev: 'HEAD' }),
    CONE_NARROWED,
  ),
  setWide: command('set dir other', ['sparse-checkout', 'set', 'dir', 'other'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['dir', 'other'] }),
  ),
  setUnderLink: command(
    'set --skip-checks deep/zz',
    ['sparse-checkout', 'set', '--skip-checks', 'deep/zz'],
    (repo) => repo.sparseCheckout.set({ patterns: ['deep/zz'], skipChecks: true }),
  ),
  setOther: command('set other', ['sparse-checkout', 'set', 'other'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['other'] }),
  ),
  checkoutBranch: command(
    'checkout ff',
    ['checkout', '-q', 'ff'],
    (repo) => repo.checkout({ rev: 'ff' }),
    CONE_NARROWED,
  ),
  mergeBranch: command(
    'merge ff',
    ['merge', '-q', 'ff'],
    (repo) => repo.merge.run({ rev: 'ff' }),
    CONE_NARROWED,
  ),
  resetHard: command(
    'reset --hard',
    ['reset', '-q', '--hard', 'HEAD'],
    (repo) => repo.reset({ mode: 'hard', rev: 'HEAD' }),
    CONE_NARROWED,
  ),
  cherryPickBranch: command(
    'cherry-pick ff',
    ['cherry-pick', 'ff'],
    (repo) => repo.cherryPick.run({ commits: ['ff'] }),
    CONE_NARROWED,
  ),
} as const satisfies Readonly<Record<string, TwinCommand>>;

type SeededCommand = readonly [TwinCommand, SeedName];

export const LEAVING: ReadonlyArray<SeededCommand> = [
  [COMMANDS.setCone, 'full'],
  [COMMANDS.setNonCone, 'full'],
  [COMMANDS.reapplyCone, 'wide'],
  [COMMANDS.reapplyNonCone, 'nonConeWide'],
];

export const LEAVING_DEEP: ReadonlyArray<SeededCommand> = [
  [COMMANDS.setCone, 'deepFull'],
  [COMMANDS.setNonCone, 'deepFull'],
  [COMMANDS.reapplyCone, 'deepWide'],
  [COMMANDS.reapplyNonCone, 'deepNonConeWide'],
];

export const ENTERING: ReadonlyArray<TwinCommand> = [
  COMMANDS.addCone,
  COMMANDS.disable,
  COMMANDS.setWide,
  COMMANDS.reapplyWide,
];

export const rowsOn = (
  pairs: ReadonlyArray<SeededCommand>,
  states: ReadonlyArray<StateName>,
  baseline: Baseline,
): ReadonlyArray<TwinRow> =>
  states.flatMap((state) =>
    pairs.map(([chosen, seed]) => ({
      label: `${seed}, ${state}, ${chosen.label}`,
      seed,
      baseline,
      states: [state],
      command: chosen,
      posixOnly: false,
    })),
  );

/** Rows over states applied together, left to right. */
export const rowsWith = (
  pairs: ReadonlyArray<SeededCommand>,
  stateSets: ReadonlyArray<ReadonlyArray<StateName>>,
  baseline: Baseline,
  posixOnly = false,
): ReadonlyArray<TwinRow> =>
  stateSets.flatMap((states) =>
    pairs.map(([chosen, seed]) => ({
      label: `${seed}, ${states.join(' + ')}, ${chosen.label}`,
      seed,
      baseline,
      states,
      command: chosen,
      posixOnly,
    })),
  );

export const onThisPlatform = (row: TwinRow): boolean => !row.posixOnly || POSIX;

const runTsgit = async (repo: string, chosen: TwinCommand): Promise<TsgitOutcome> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * MS_PER_SECOND);
  const opened = await openRepository({ cwd: repo });
  try {
    return { kind: 'resolved', value: await chosen.tsgit(opened) };
  } catch (error) {
    if (error instanceof TsgitError) return { kind: 'refused', data: error.data };
    throw error;
  } finally {
    await opened.dispose();
    vi.useRealTimers();
  }
};

const baselineOf = async (repo: string, baseline: Baseline): Promise<void> => {
  if (baseline === 'settled') await settleFresh(repo);
  else await touchAll(repo, DRIFT_DATE);
};

const applyStates = async (repo: string, row: TwinRow): Promise<void> => {
  for (const state of row.states) await STATES[state](repo);
  const { patternFile } = row.command;
  if (patternFile === undefined) return;
  await writeFile(path.join(repo, GIT_DIRECTORY, 'info', 'sparse-checkout'), patternFile);
};

export const createSeedCache = async (prefix: string): Promise<SeedCache> => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  const seeds = new Map<SeedName, Promise<string>>();
  let twins = 0;
  const seedOf = (name: SeedName): Promise<string> => {
    const known = seeds.get(name);
    if (known) return known;
    const dir = path.join(root, `seed-${name.replace(':', '-')}`);
    const built = buildSeed(dir, name).then(() => dir);
    seeds.set(name, built);
    return built;
  };
  const twin = async (seed: string, kind: string, row: TwinRow): Promise<string> => {
    twins += 1;
    const repo = path.join(root, `${kind}-${twins}`);
    await cp(seed, repo, { recursive: true });
    await baselineOf(repo, row.baseline);
    await applyStates(repo, row);
    return repo;
  };
  const run = async (row: TwinRow): Promise<TwinRun> => {
    const seed = await seedOf(row.seed);
    const tsgitRepo = await twin(seed, 'tsgit', row);
    const gitRepo = await twin(seed, 'git', row);
    const { exitCode, stderr } = tryGitIn(gitRepo, row.command.git);
    const outcome = await runTsgit(tsgitRepo, row.command);
    return { gitRepo, tsgitRepo, git: { exitCode, stderr }, tsgit: outcome };
  };
  return { run, dispose: () => rm(root, { recursive: true, force: true }) };
};

export interface SparseState {
  readonly files: Readonly<Record<string, string>>;
  readonly index: string;
  readonly refs: string;
  readonly head: string;
  readonly operation: Readonly<Record<string, string>>;
  readonly sparseFile: string;
  readonly sparseKeys: string;
}

const OPERATION_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'AUTO_MERGE',
  'ORIG_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'MERGE_AUTOSTASH',
  'SQUASH_MSG',
] as const;
const OPERATION_DIRECTORIES = ['sequencer', 'rebase-merge', 'rebase-apply'] as const;

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

const readOrEmpty = async (file: string): Promise<string> => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return '';
    throw error;
  }
};

const filesUnder = async (directory: string): Promise<ReadonlyArray<string>> => {
  try {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
};

const operationOf = async (repo: string): Promise<Record<string, string>> => {
  const gitDir = path.join(repo, GIT_DIRECTORY);
  const nested = await Promise.all(
    OPERATION_DIRECTORIES.map((name) => filesUnder(path.join(gitDir, name))),
  );
  const names = [...OPERATION_FILES.map((name) => path.join(gitDir, name)), ...nested.flat()];
  const bodies = await Promise.all(names.map(readOrEmpty));
  return Object.fromEntries(names.map((name, i) => [path.relative(gitDir, name), bodies[i] ?? '']));
};

const headOf = (repo: string): string => {
  const symbolic = tryGitIn(repo, ['symbolic-ref', '-q', 'HEAD']);
  const target = symbolic.exitCode === 0 ? symbolic.stdout : gitIn(repo, ['rev-parse', 'HEAD']);
  return `${target}${gitIn(repo, ['rev-parse', 'HEAD'])}`;
};

const sparseKeysOf = (repo: string): string => {
  const keys = tryGitIn(repo, [
    'config',
    '--get-regexp',
    '^(core\\.sparsecheckout|core\\.sparsecheckoutcone|index\\.sparse)$',
  ]);
  return keys.exitCode === 0 ? keys.stdout : '';
};

export const sparseState = async (repo: string): Promise<SparseState> => ({
  files: await diskOf(repo),
  index: gitIn(repo, ['ls-files', '-s', '-v']),
  refs: gitIn(repo, ['for-each-ref', '--format=%(refname) %(objectname)']),
  head: headOf(repo),
  operation: await operationOf(repo),
  sparseFile: await readOrEmpty(path.join(repo, GIT_DIRECTORY, 'info', 'sparse-checkout')),
  sparseKeys: sparseKeysOf(repo),
});

export const NOT_UP_TO_DATE_WARNING =
  'warning: The following paths are not up to date and were left despite sparse patterns:';
export const UNMERGED_WARNING =
  'warning: The following paths are unmerged and were left despite sparse patterns:';

/** The paths git lists, tab-indented, under a warning header. */
export const warnedPaths = (stderr: string, header: string): ReadonlyArray<string> => {
  const lines = stderr.split('\n');
  const start = lines.indexOf(header);
  if (start === -1) return [];
  const listed = lines.slice(start + 1);
  const end = listed.findIndex((line) => !line.startsWith('\t'));
  return (end === -1 ? listed : listed.slice(0, end)).map((line) => line.slice(1));
};

interface SparseReport {
  readonly retained?: ReadonlyArray<string>;
  readonly unmerged?: ReadonlyArray<string>;
  readonly untrackedDirectories?: ReadonlyArray<string>;
}

const UNTRACKED_DIRECTORY_WARNING =
  /^warning: directory '(.*)\/' contains untracked files, but is not in the sparse-checkout cone$/;

/** The directories git names as kept for the untracked files they hold, in the order it warns. */
export const keptDirectories = (stderr: string): ReadonlyArray<string> =>
  stderr.split('\n').flatMap((line) => {
    const kept = UNTRACKED_DIRECTORY_WARNING.exec(line)?.[1];
    return kept === undefined ? [] : [kept];
  });

export const gitReport = (stderr: string): SparseReport & { retained: ReadonlyArray<string> } => {
  const unmerged = warnedPaths(stderr, UNMERGED_WARNING);
  const untrackedDirectories = keptDirectories(stderr);
  return {
    retained: warnedPaths(stderr, NOT_UP_TO_DATE_WARNING),
    ...(unmerged.length > 0 ? { unmerged } : {}),
    ...(untrackedDirectories.length > 0 ? { untrackedDirectories } : {}),
  };
};

const stringsAt = (value: object, key: string): ReadonlyArray<string> | undefined => {
  const listed: unknown = Reflect.get(value, key);
  if (!Array.isArray(listed)) return undefined;
  return listed.filter((item): item is string => typeof item === 'string');
};

export const sparseReport = (outcome: TsgitOutcome): SparseReport => {
  if (outcome.kind !== 'resolved') return {};
  if (typeof outcome.value !== 'object' || outcome.value === null) return {};
  const retained = stringsAt(outcome.value, 'retained');
  const unmerged = stringsAt(outcome.value, 'unmerged');
  const untrackedDirectories = stringsAt(outcome.value, 'untrackedDirectories');
  return {
    ...(retained ? { retained } : {}),
    ...(unmerged ? { unmerged } : {}),
    ...(untrackedDirectories ? { untrackedDirectories } : {}),
  };
};

export interface EntryObservables {
  readonly path: string;
  readonly zero: {
    readonly ctime: boolean;
    readonly mtime: boolean;
    readonly dev: boolean;
    readonly ino: boolean;
    readonly size: boolean;
  };
  /** The raw ce_flags hex, e.g. `4000c000` for skip-worktree beside assume-unchanged. */
  readonly flags: string;
}

export interface FlagOutState extends SparseState {
  readonly entries: ReadonlyArray<EntryObservables>;
  readonly diffFiles: ReadonlyArray<string>;
  readonly refreshed: { readonly output: string; readonly diffFiles: ReadonlyArray<string> };
}

const ENTRY_HEADER = /^\S+ \d+ [0-9a-f]+ \d\t(.*)$/;
const TIME_COLUMN = /^\s+(?:ctime|mtime): (\d+):(\d+)$/;
const DEV_COLUMN = /^\s+dev: (\d+)\tino: (\d+)$/;
const SIZE_COLUMN = /^\s+size: (\d+)\tflags: ([0-9a-f]+)$/;

const isZeroTime = (line: string): boolean => {
  const match = TIME_COLUMN.exec(line);
  return match?.[1] === '0' && match[2] === '0';
};

const entryOf = (path: string, lines: ReadonlyArray<string>): EntryObservables => {
  const [ctime = '', mtime = '', dev = '', , size = ''] = lines;
  const devMatch = DEV_COLUMN.exec(dev);
  const sizeMatch = SIZE_COLUMN.exec(size);
  return {
    path,
    zero: {
      ctime: isZeroTime(ctime),
      mtime: isZeroTime(mtime),
      dev: devMatch?.[1] === '0',
      ino: devMatch?.[2] === '0',
      size: sizeMatch?.[1] === '0',
    },
    flags: sizeMatch?.[2] ?? '',
  };
};

const ENTRY_DEBUG_LINES = 5;

/** Parses `ls-files --debug -s -v`: one header line, then five stat lines, per entry. */
const entriesOf = (debug: string): ReadonlyArray<EntryObservables> => {
  const lines = debug.split('\n');
  const entries: EntryObservables[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const header = ENTRY_HEADER.exec(lines[at] ?? '');
    if (header?.[1] === undefined) continue;
    entries.push(entryOf(header[1], lines.slice(at + 1, at + 1 + ENTRY_DEBUG_LINES)));
  }
  return entries;
};

const namesOf = (output: string): ReadonlyArray<string> => output.split('\n').filter(Boolean);

const refreshedOf = async (repo: string): Promise<FlagOutState['refreshed']> => {
  const copy = `${repo}-refreshed`;
  await cp(repo, copy, { recursive: true });
  try {
    const attempt = tryGitIn(copy, ['update-index', '-q', '--refresh']);
    if (attempt.exitCode > 1) throw new Error(attempt.stderr);
    return {
      output: `${attempt.stdout}${attempt.stderr}`,
      diffFiles: namesOf(gitIn(copy, ['diff-files', '--name-only'])),
    };
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
};

export const flagOutState = async (repo: string): Promise<FlagOutState> => ({
  ...(await sparseState(repo)),
  entries: entriesOf(gitIn(repo, ['ls-files', '--debug', '-s', '-v'])),
  diffFiles: namesOf(gitIn(repo, ['diff-files', '--name-only'])),
  refreshed: await refreshedOf(repo),
});

/** `ls-files -v` with git's read clear turned off by the config, so a present file shows the bit as stored. */
export const rawBits = (repo: string): ReadonlyArray<string> =>
  gitIn(repo, ['-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-v'])
    .split('\n')
    .filter((line) => line !== '');
