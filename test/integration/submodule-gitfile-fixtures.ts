/**
 * Harness of the submodule suites: one git peer, superprojects built by git, and the state a
 * command leaves. `runBoth` seeds a site, copies it, runs git in one and tsgit in the other.
 *
 * A site is one directory holding the superproject (`work`) and whatever a seed puts beside it,
 * so that a relative pointer to an outside repository survives the copy.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { disposePackRegistry } from '../../src/application/primitives/read-object.js';
import { TsgitError } from '../../src/domain/error.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { commitAll, DATED_ENV, gitlink, write } from './rebase-patch-fixtures.js';

export const NAMES: ReadonlyArray<string> = [
  'Icon\r',
  't\tb',
  'n\nl',
  's\x01x',
  'e\x1bx',
  'd\x7fl',
  'd\x01r/f',
  'q\r/f',
  'I\rn',
  'q/f\r',
];
/** The names git can register, check out and write in a section header. */
export const SAFE_NAMES: ReadonlyArray<string> = NAMES.filter(
  (name) => !['Icon\r', 'q/f\r', 'n\nl'].includes(name),
);

export const PEER_URL = 'http://peer.example/up/.git';
/** How many gitlinks lie one below the other in a nested peer. */
export type Depth = 1 | 2;
const NESTED_URLS: Readonly<Record<Depth, string>> = {
  1: 'http://peer.example/one/.git',
  2: 'http://peer.example/two/.git',
};
const SUPERPROJECT = 'work';
const GIT_SUCCESS = 0;

/** macOS refuses to compile a raw byte as a regular expression in a UTF-8 locale. */
const ENV: NodeJS.ProcessEnv = { ...DATED_ENV, LC_ALL: 'C' };

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-submodule-gitfile-')));
export const upstream = path.join(root, 'up');
let sites = 0;

const nestedPeerDir = (depth: Depth): string => path.join(root, `nested-${depth}`);

const PEER_ARGS = [
  '-c',
  `url.${upstream}.insteadOf=${PEER_URL}`,
  ...([1, 2] as const).flatMap((depth) => [
    '-c',
    `url.${nestedPeerDir(depth)}.insteadOf=${NESTED_URLS[depth]}`,
  ]),
  '-c',
  'protocol.file.allow=always',
];

interface GitRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** git in `dir`, the peer reached by its path; a refusal is answered, not thrown. */
export const spawnGit = (dir: string, args: ReadonlyArray<string>): GitRun => {
  const run = spawnSync('git', [...PEER_ARGS, '-C', dir, ...args], {
    env: ENV,
    encoding: 'utf8',
    timeout: GIT_SPAWN_TIMEOUT_MS,
  });
  if (run.error !== undefined) throw run.error;
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
};

/** The output of a git call a seed relies on. */
export const theirs = (dir: string, ...args: ReadonlyArray<string>): string => {
  const run = spawnGit(dir, args);
  if (run.exitCode !== GIT_SUCCESS) {
    throw new Error(`git ${JSON.stringify(args)} exited ${run.exitCode}: ${run.stderr}`);
  }
  return run.stdout;
};

const initRepository = (dir: string): void => {
  mkdirSync(dir, { recursive: true });
  theirs(dir, 'init', '-q', '-b', 'main');
  theirs(dir, 'config', 'user.name', 'A');
  theirs(dir, 'config', 'user.email', 'a@x');
};

const headOf = (dir: string): string => theirs(dir, 'rev-parse', 'HEAD').trim();

/** The peer's two commits: `a`, then `a` edited and `b` added. */
const buildPeer = (): { readonly first: string; readonly second: string } => {
  initRepository(upstream);
  write(upstream, 'a', 'a\n');
  commitAll(upstream, 'c1');
  const first = headOf(upstream);
  write(upstream, 'a', 'a2\n');
  write(upstream, 'b', 'b\n');
  commitAll(upstream, 'c2');
  return { first, second: headOf(upstream) };
};

const peer = GIT_AVAILABLE ? buildPeer() : { first: '', second: '' };
export const FIRST = peer.first;
export const SECOND = peer.second;

export const removeSites = (): void => {
  rmSync(root, { recursive: true, force: true });
};

export interface Sub {
  readonly name: string;
  readonly path: string;
  /** The commit the gitlink records, `FIRST` by default. */
  readonly pin?: string;
  /** More lines of the section, each with its tab and line end. */
  readonly extra?: string;
}

const escapedSection = (name: string): string => name.replace(/["\\]/g, '\\$&');

const CONFIG_ESCAPES: Readonly<Record<string, string>> = {
  '\n': '\\n',
  '\t': '\\t',
  '"': '\\"',
  '\\': '\\\\',
};

/** A value as git's config writer puts it down. */
const configValue = (value: string): string => {
  const escaped = value.replace(/[\n\t"\\]/g, (char) => CONFIG_ESCAPES[char] as string);
  return /^ | $|[;#\r]/.test(value) ? `"${escaped}"` : escaped;
};

export const row = (name: string, subPath: string, extra = ''): string =>
  `[submodule "${escapedSection(name)}"]\n\tpath = ${configValue(subPath)}\n\turl = ${PEER_URL}\n${extra}`;

/** A commit of `k`, the start of every superproject. */
export const based = (dir: string): void => {
  initRepository(dir);
  write(dir, 'k', 'k\n');
  commitAll(dir, 'base');
};

const commitSubmodules = (dir: string, subs: ReadonlyArray<Sub>): void => {
  write(dir, '.gitmodules', subs.map((sub) => row(sub.name, sub.path, sub.extra)).join(''));
  theirs(dir, 'add', '.gitmodules');
  theirs(dir, 'commit', '-q', '-m', 'super');
};

/** A committed superproject with a gitlink and a `.gitmodules` row for each submodule. */
export const registered = (dir: string, subs: ReadonlyArray<Sub>): void => {
  based(dir);
  for (const sub of subs) gitlink(dir, sub.path, sub.pin ?? FIRST);
  commitSubmodules(dir, subs);
};

/** `registered`, then git's `submodule update --init`. */
export const updated = (dir: string, subs: ReadonlyArray<Sub>): void => {
  registered(dir, subs);
  theirs(dir, 'submodule', '-q', 'update', '--init');
};

/** A superproject whose submodules carry their repository in their own `.git` directory. */
export const embedded = (dir: string, subs: ReadonlyArray<Sub>): void => {
  based(dir);
  for (const sub of subs) {
    theirs(dir, 'clone', '-q', PEER_URL, sub.path);
    theirs(path.join(dir, sub.path), 'checkout', '-q', sub.pin ?? FIRST);
    theirs(dir, 'update-index', '--add', '--cacheinfo', `160000,${sub.pin ?? FIRST},${sub.path}`);
  }
  commitSubmodules(dir, subs);
};

const nestedPeers = new Set<Depth>();

const innerRow = (url: string): string => `[submodule "inner"]\n\tpath = inner\n\turl = ${url}\n`;

/** A peer holding `a` and a gitlink `inner`, to the first peer or to the peer one level less deep. */
const nestedPeer = (depth: Depth): string => {
  const dir = nestedPeerDir(depth);
  if (nestedPeers.has(depth)) return dir;
  const below = depth === 1 ? { url: PEER_URL, head: FIRST } : peerBelow();
  initRepository(dir);
  write(dir, 'a', 'a\n');
  write(dir, '.gitmodules', innerRow(below.url));
  theirs(dir, 'add', 'a', '.gitmodules');
  gitlink(dir, 'inner', below.head);
  theirs(dir, 'commit', '-q', '-m', 'nested');
  nestedPeers.add(depth);
  return dir;
};

const peerBelow = () => ({ url: NESTED_URLS[1], head: headOf(nestedPeer(1)) });

/** `.gitmodules` and the gitlink of a nested peer at `at`, in a repository already begun. */
export const nestedRow = (dir: string, at: string, depth: Depth): void => {
  write(dir, '.gitmodules', `[submodule "${at}"]\n\tpath = ${at}\n\turl = ${NESTED_URLS[depth]}\n`);
  theirs(dir, 'add', '.gitmodules');
};

/** The `.git` entries of a nested checkout, one for each level. */
export const innerDotGits = (at: string, depth: Depth): ReadonlyArray<string> =>
  Array.from({ length: depth }, (_, level) => `${at}${'/inner'.repeat(level + 1)}/.git`);

const assertPresent = (dir: string, files: ReadonlyArray<string>): void => {
  const missing = files.filter((file) => lstatOrAbsent(path.join(dir, file)) === undefined);
  if (missing.length > 0) throw new Error(`the nested fixture lacks ${missing.join(', ')}`);
};

/** A superproject with a nested peer at `at`, git's `submodule update --init --recursive` run. */
export const nestedIn = (
  dir: string,
  { path: at, depth = 1 }: { readonly path: string; readonly depth?: Depth },
): void => {
  const peerDir = nestedPeer(depth);
  based(dir);
  gitlink(dir, at, headOf(peerDir));
  nestedRow(dir, at, depth);
  theirs(dir, 'commit', '-q', '-m', 'super');
  theirs(dir, 'submodule', '-q', 'update', '--init', '--recursive');
  assertPresent(dir, innerDotGits(at, depth));
};

/** As `nestedIn` at one level, the repository of `at` kept in its own `.git` directory. */
export const nestedEmbeddedIn = (dir: string, at: string): void => {
  const head = headOf(nestedPeer(1));
  based(dir);
  theirs(dir, 'clone', '-q', NESTED_URLS[1], at);
  theirs(path.join(dir, at), 'submodule', '-q', 'update', '--init');
  theirs(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},${at}`);
  nestedRow(dir, at, 1);
  theirs(dir, 'commit', '-q', '-m', 'super');
  assertPresent(dir, innerDotGits(at, 1));
};

/**
 * As `nestedIn` at one level, the checkout at `at` a linked worktree of the repository `main`
 * beside the superproject: its `.git` file names a directory that holds `commondir`.
 */
export const nestedWorktreeIn = (dir: string, at: string): void => {
  const head = headOf(nestedPeer(1));
  const main = path.join(path.dirname(dir), 'main');
  based(dir);
  theirs(path.dirname(dir), 'clone', '-q', NESTED_URLS[1], 'main');
  gitlink(dir, at, head);
  theirs(main, 'worktree', 'add', '-q', '--detach', path.join(dir, at), head);
  theirs(path.join(dir, at), 'submodule', '-q', 'update', '--init');
  nestedRow(dir, at, 1);
  theirs(dir, 'commit', '-q', '-m', 'super');
  assertPresent(dir, innerDotGits(at, 1));
};

/** Where the repository a `.git` file reaches through a link lies, and where its text alone points. */
export interface ClimbingPointer {
  readonly given: string;
  readonly pointer: string;
  /** The link the pointer goes through, and its target, from the superproject. */
  readonly link: readonly [name: string, target: string];
  /** From the superproject, as the kernel and git resolve the pointer. */
  readonly real: string;
  /** From the superproject, with each `..` taken as text. */
  readonly decoy: string;
}

export const CLIMBING_POINTERS: ReadonlyArray<ClimbingPointer> = [
  {
    given: 'the repository inside, a decoy outside',
    pointer: '../lnk/../../outside/repo',
    link: ['lnk', '.git/x/y/z'],
    real: '.git/x/outside/repo',
    decoy: '../outside/repo',
  },
  {
    given: 'the repository outside, a decoy inside',
    pointer: '../lnk/../repo',
    link: ['lnk', '../outside/dir'],
    real: '../outside/repo',
    decoy: 'repo',
  },
];

const settledIn = (dir: string, gitDir: string, at: string, commit: string): void => {
  const file = path.join(dir, gitDir, 'config');
  const worktree = path.relative(path.join(dir, gitDir), path.join(dir, at));
  theirs(dir, 'config', '--file', file, 'core.worktree', worktree);
  writeFileSync(path.join(dir, gitDir, 'HEAD'), `${commit}\n`);
};

/**
 * The checked-out submodule at `at`, named after its path, read through a `gitdir:` line whose `..`
 * follows a link. The repository keeps the recorded commit; the decoy is on another one.
 */
export const throughClimbingPointer = (
  dir: string,
  at: string,
  { pointer, link: [name, target], real, decoy }: ClimbingPointer,
): void => {
  for (const place of [target, path.dirname(real), path.dirname(decoy)]) {
    mkdirSync(path.join(dir, place), { recursive: true });
  }
  cpSync(path.join(dir, '.git/modules', at), path.join(dir, decoy), { recursive: true });
  renameSync(path.join(dir, '.git/modules', at), path.join(dir, real));
  settledIn(dir, real, at, FIRST);
  settledIn(dir, decoy, at, SECOND);
  symlinkSync(target, path.join(dir, name));
  writeFileSync(path.join(dir, at, '.git'), `gitdir: ${pointer}\n`);
};

/** One relative path, its mode while a command runs and the mode it gets back. */
export interface Sealed {
  readonly at: string;
  readonly mode: number;
  readonly restored: number;
  /** Where the path is once the command has run, when it takes it along. */
  readonly leftAt?: string;
}

/** git's command with `sealed` in force, its exit code answered after the mode is restored. */
export const gitUnder = (
  { at, mode, restored, leftAt = at }: Sealed,
  command: string,
): ReadonlyArray<string> => [
  '-c',
  `alias.sealed=!chmod ${mode.toString(8)} ${at}; git ${command}; code=$?; chmod ${restored.toString(8)} ${leftAt}; exit $code`,
  'sealed',
];

export const callUnder =
  ({ at, mode, restored, leftAt = at }: Sealed, call: (ctx: Context) => Promise<unknown>) =>
  async (ctx: Context): Promise<unknown> => {
    const dir = ctx.layout.workDir as string;
    chmodSync(path.join(dir, at), mode);
    try {
      return await call(ctx);
    } finally {
      const left = existsSync(path.join(dir, leftAt)) ? leftAt : at;
      chmodSync(path.join(dir, left), restored);
    }
  };

/** Replaces the paths that differ from one run to the next by fixed labels. */
type Labels = (text: string) => string;

const labelsOf = (dir: string): Labels => {
  const places: ReadonlyArray<readonly [string, string]> = [
    [dir, '<dir>'],
    [path.dirname(dir), '<site>'],
    [upstream, '<up>'],
  ];
  return (text) => places.reduce((out, [place, label]) => out.replaceAll(place, label), text);
};

const lstatOrAbsent = (file: string): Stats | undefined =>
  lstatSync(file, { throwIfNoEntry: false });

const textOf = (file: string): string => readFileSync(file, 'latin1');

const namesIn = (dir: string): ReadonlyArray<string> => readdirSync(dir).sort();

const isDirectory = (file: string): boolean => lstatOrAbsent(file)?.isDirectory() === true;

/** A link by its target, a file by its bytes. */
const leafOf = (file: string): string =>
  lstatSync(file).isSymbolicLink() ? `-> ${readlinkSync(file)}` : `= ${textOf(file)}`;

/** Every entry below `dir`, a `.git` directory named but not entered. */
const workTreeOf = (dir: string, below = ''): ReadonlyArray<string> =>
  namesIn(path.join(dir, below)).flatMap((name) => {
    const entry = below === '' ? name : `${below}/${name}`;
    if (entry === '.git') return [];
    const file = path.join(dir, entry);
    if (!isDirectory(file)) return [`${entry} ${leafOf(file)}`];
    return name === '.git' ? [`${entry}/`] : [`${entry}/`, ...workTreeOf(dir, entry)];
  });

/** The lines a repository's own file system dictates. */
const HOST_KEYS = /^\t(logallrefupdates|ignorecase|precomposeunicode) = /;

const configOf = (file: string): string | undefined =>
  lstatOrAbsent(file) === undefined
    ? undefined
    : textOf(file)
        .split('\n')
        .filter((line) => !HOST_KEYS.test(line))
        .join('\n');

const isRepository = (dir: string): boolean =>
  ['HEAD', 'config'].some((name) => lstatOrAbsent(path.join(dir, name)) !== undefined);

/** The module directories below `modules`, nested ones included; an empty leftover too. */
const modulesIn = (modules: string): ReadonlyArray<string> => {
  if (!isDirectory(modules)) return [];
  return namesIn(modules).flatMap((name) => {
    const dir = path.join(modules, name);
    if (!isDirectory(dir)) return [];
    if (isRepository(dir)) {
      return [name, ...modulesIn(path.join(dir, 'modules')).map((sub) => `${name}/modules/${sub}`)];
    }
    if (namesIn(dir).length === 0) return [`${name}/ (empty)`];
    return modulesIn(dir).map((sub) => `${name}/${sub}`);
  });
};

const ZERO_ID = /^0+$/;

/** A commit by a name both runs share: the peer's by its own, any other by tree and subject. */
const commitOf = (gitDir: string, oid: string): string => {
  if (oid === FIRST) return '<first>';
  if (oid === SECOND) return '<second>';
  if (ZERO_ID.test(oid)) return '<zero>';
  return theirs(root, `--git-dir=${gitDir}`, 'log', '-1', '--format=%T %s', oid).trim();
};

const reflogLine = (gitDir: string, line: string): string => {
  const [ids = '', subject = ''] = line.split('\t');
  const [from = '', to = ''] = ids.split(' ');
  const action = subject.replace(/^clone: from .*/, 'clone: from <peer>');
  return `${commitOf(gitDir, from)} ${commitOf(gitDir, to)} ${action}`;
};

const headState = (gitDir: string): string | undefined => {
  const file = path.join(gitDir, 'HEAD');
  if (lstatOrAbsent(file) === undefined) return undefined;
  const text = textOf(file).trim();
  return text.startsWith('ref: ') ? text : commitOf(gitDir, text);
};

const reflogState = (gitDir: string): ReadonlyArray<string> => {
  const file = path.join(gitDir, 'logs/HEAD');
  if (lstatOrAbsent(file) === undefined) return [];
  return textOf(file)
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => reflogLine(gitDir, line));
};

const moduleOf = (modules: string, name: string) => {
  const gitDir = path.join(modules, name);
  return {
    name,
    head: headState(gitDir),
    config: configOf(path.join(gitDir, 'config')),
    reflog: reflogState(gitDir),
  };
};

/** git's answer, a refusal included: `status` dies over a `.git` that leads nowhere. */
const reported = (dir: string, ...args: ReadonlyArray<string>) => {
  const { exitCode, stdout } = spawnGit(dir, args);
  return { exitCode, stdout };
};

const labelled = <T>(state: T, labels: Labels): T =>
  JSON.parse(JSON.stringify(state), (_key, value: unknown) =>
    typeof value === 'string' ? labels(value) : value,
  ) as T;

export const moduleState = (dir: string, gitDir: string = path.join(dir, '.git')) => {
  const modules = path.join(gitDir, 'modules');
  const names = modulesIn(modules);
  const state = {
    index: reported(dir, 'ls-files', '-s', '-z'),
    status: reported(dir, 'status', '--porcelain', '-z'),
    workTree: workTreeOf(dir),
    config: configOf(path.join(gitDir, 'config')),
    modules: names,
    repositories: names.map((name) => moduleOf(modules, name)),
  };
  return labelled(state, labelsOf(dir));
};

export type ModuleState = ReturnType<typeof moduleState>;

const LEFT_OUT = new Set([
  'objects',
  'hooks',
  'info',
  'description',
  'packed-refs',
  'branches',
  'ORIG_HEAD',
  'COMMIT_EDITMSG',
]);
const EPOCH_AND_ZONE = /\d{10} [+-]\d{4}/g;

const outsideLeaf = (dir: string, entry: string): string => {
  const file = path.join(dir, entry);
  // An index holds the stat of its own files: present is all two runs can share.
  if (path.basename(entry) === 'index') return entry;
  return `${entry} ${leafOf(file).replace(EPOCH_AND_ZONE, '<date>')}`;
};

const outsideEntries = (dir: string, below: string): ReadonlyArray<string> =>
  namesIn(path.join(dir, below)).flatMap((name) => {
    if (LEFT_OUT.has(name)) return [];
    const entry = below === '' ? name : `${below}/${name}`;
    if (!isDirectory(path.join(dir, entry))) return [outsideLeaf(dir, entry)];
    return [`${entry}/`, ...outsideEntries(dir, entry)];
  });

/** Every file of a directory outside the superproject, git directories included. */
export const outsideState = (dir: string): ReadonlyArray<string> =>
  labelled(outsideEntries(dir, ''), labelsOf(path.join(path.dirname(dir), SUPERPROJECT)));

const newSite = (): string => {
  sites += 1;
  return path.join(root, `site-${sites}`);
};

/** Whether anything in the directory names `place`, by its bytes or as a link target. */
const pointsAt = (dir: string, place: string): boolean =>
  namesIn(dir).some((name) => {
    const file = path.join(dir, name);
    if (isDirectory(file)) return pointsAt(file, place);
    return leafOf(file).includes(place);
  });

type Seed = (dir: string) => void;

const seededSite = (seed: Seed): string => {
  const site = newSite();
  mkdirSync(site);
  seed(path.join(site, SUPERPROJECT));
  return site;
};

/** A second site as the first: copied, or seeded again when the copy would name the first. */
const twinOf = (site: string, seed: Seed): string => {
  const twin = newSite();
  cpSync(site, twin, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  if (!pointsAt(twin, Buffer.from(site).toString('latin1'))) return twin;
  rmSync(twin, { recursive: true });
  return seededSite(seed);
};

/** What one call of tsgit answered: its result, or the data of its refusal. */
export type Attempt = { readonly result: unknown } | { readonly error: TsgitError['data'] };

const attempt = async (
  ctx: Context,
  call: (ctx: Context) => Promise<unknown>,
): Promise<Attempt> => {
  try {
    return { result: await call(ctx) };
  } catch (error) {
    if (error instanceof TsgitError) return { error: error.data };
    throw error;
  }
};

const attempts = async (
  dir: string,
  call: (ctx: Context) => Promise<unknown>,
  times: number,
): Promise<ReadonlyArray<Attempt>> => {
  const ctx: Context = {
    ...createNodeContext({ workDir: dir }),
    transport: backendTransport(root),
  };
  const made: Attempt[] = [];
  try {
    while (made.length < times) made.push(await attempt(ctx, call));
  } finally {
    await disposePackRegistry(ctx);
  }
  return made;
};

export interface Outcome {
  readonly git: {
    readonly dir: string;
    readonly exitCodes: ReadonlyArray<number | null>;
    readonly state: ModuleState;
  };
  readonly ours: {
    readonly dir: string;
    readonly attempts: ReadonlyArray<Attempt>;
    readonly state: ModuleState;
  };
}

const GITFILE_PREFIX = 'gitdir: ';

/** The git directory of a superproject: its `.git`, or what the file of a linked worktree names. */
const gitDirOf = (dir: string): string => {
  const dotGit = path.join(dir, '.git');
  return statSync(dotGit).isDirectory()
    ? dotGit
    : textOf(dotGit).slice(GITFILE_PREFIX.length).trim();
};

/**
 * Seeds two sites alike, then runs git on one and `call` on the other, `times` over, both in the
 * directory `at` of their site.
 */
export const runBoth = async (
  seed: Seed,
  gitArgs: ReadonlyArray<string>,
  call: (ctx: Context) => Promise<unknown>,
  {
    times = 1,
    at = SUPERPROJECT,
  }: { readonly times?: number; readonly at?: string | undefined } = {},
): Promise<Outcome> => {
  const site = seededSite(seed);
  const dir = path.join(twinOf(site, seed), at);
  const gitSide = path.join(site, at);
  const exitCodes = Array.from({ length: times }, () => spawnGit(gitSide, gitArgs).exitCode);
  const made = await attempts(dir, call, times);
  return {
    git: { dir: gitSide, exitCodes, state: moduleState(gitSide, gitDirOf(gitSide)) },
    ours: { dir, attempts: made, state: moduleState(dir, gitDirOf(dir)) },
  };
};
