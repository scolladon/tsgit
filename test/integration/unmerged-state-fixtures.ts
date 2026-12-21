/**
 * The states a merge or a pull is refused over: a history with one conflicted file `c`, and one
 * repository per operation that stops on it, each leaving `c` at stages 1, 2 and 3.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

export const EPOCH = 1_700_000_000;

export const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'a',
  GIT_AUTHOR_EMAIL: 'a@a',
  GIT_COMMITTER_NAME: 'a',
  GIT_COMMITTER_EMAIL: 'a@a',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
};

export const PEER_URL = 'https://example.com/peer.git';

export type StateLayout = 'flat' | 'nested';
export type StateName =
  | 'none'
  | 'st'
  | 'co'
  | 'cp'
  | 'rv'
  | 'mg'
  | 'rb'
  | 'stk'
  | 'sts'
  | 'stx'
  | 'am'
  | 'seq'
  | 'rba'
  | 'mas'
  | 'cpr'
  | 'rvr'
  | 'mgr'
  | 'rbr'
  | 'sequenceDone'
  | 'squashDone'
  | 'applyDone'
  | 'amr'
  | 'sequenceBare'
  | 'bis'
  | 'asr'
  | 'autoMergeLeft';

export interface StateRoot {
  readonly root: string;
  readonly peerRoot: string;
  readonly peerPath: string;
}

export interface Twins {
  readonly gitDir: string;
  readonly tsDir: string;
}

const QUIET_CONFIG = ['-c', 'commit.gpgsign=false', '-c', 'core.editor=true'];

/** Runs git in `dir` and reports how it ended; a refusal is data here, not a throw. */
export const gitRun = (
  dir: string,
  args: ReadonlyArray<string>,
): { readonly exitCode: number; readonly stderr: string } => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', dir, ...QUIET_CONFIG, ...args], {
    env: DATED_ENV,
  });
  return { exitCode, stderr };
};

const gitOut = (dir: string, args: ReadonlyArray<string>): string =>
  tryRunGitWithExit(['-C', dir, ...QUIET_CONFIG, ...args], { env: DATED_ENV }).stdout;

const put = (dir: string, file: string, text: string): void => {
  const target = path.join(dir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text);
};

const step = (dir: string, ...commands: ReadonlyArray<ReadonlyArray<string>>): void => {
  for (const args of commands) gitRun(dir, args);
};

const branchOff = (dir: string, base: string, name: string, file: string, text: string): void => {
  step(dir, ['checkout', '-q', base], ['checkout', '-qb', name]);
  put(dir, file, text);
  step(dir, ['add', '.'], ['commit', '-qm', name]);
};

const buildTemplate = (template: string, layout: StateLayout): void => {
  step(template, ['-c', 'init.defaultBranch=main', 'init', '-q']);
  step(template, ['config', 'user.name', 'a'], ['config', 'user.email', 'a@a']);
  put(template, 'keep', 'k\n');
  put(template, 'c', 'base\n');
  if (layout === 'nested') {
    put(template, 'dir/d', 'd\n');
    put(template, 'other/o2', 'o2\n');
  }
  step(template, ['add', '.'], ['commit', '-qm', 'base'], ['branch', 'base']);
  branchOff(template, 'base', 'u3', 'n', 'n\n');
  branchOff(template, 'base', 'u4', 'o', 'o\n');
  branchOff(template, 'base', 'u5', 'c', 'u5\n');
  branchOff(template, 'base', 'x', 'c', 'x\n');
  step(template, ['checkout', '-q', 'main']);
  put(template, 'c', 'stash\n');
  step(template, ['stash', 'push', '-q']);
  put(template, 'c', 'main\n');
  step(template, ['commit', '-qam', 'main']);
  put(template, 'c', 'main2\n');
  step(template, ['commit', '-qam', 'main2']);
  branchOff(template, 'main', 'ff', 'f', 'f\n');
  step(template, ['checkout', '-q', 'main']);
};

export const createStateRoot = (slug: string, layout: StateLayout): StateRoot => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), `tsgit-${slug}-`)));
  const template = path.join(root, 'template');
  const peerRoot = path.join(root, 'peer');
  const peerPath = path.join(peerRoot, 'peer.git');
  mkdirSync(template);
  mkdirSync(peerRoot);
  buildTemplate(template, layout);
  step(root, ['clone', '-q', '--bare', template, peerPath]);
  step(template, ['remote', 'add', 'origin', peerPath]);
  return { root, peerRoot, peerPath };
};

const resolveC = (dir: string): void => step(dir, ['checkout', 'HEAD', '--', 'c']);

const STATE_COMMANDS: Readonly<Record<StateName, (dir: string, root: string) => void>> = {
  none: () => undefined,
  st: (dir) => step(dir, ['stash', 'apply']),
  stk: (dir) => {
    step(dir, ['stash', 'apply']);
    put(dir, 'keep', 'kk\n');
  },
  sts: (dir) => step(dir, ['sparse-checkout', 'set', 'dir'], ['stash', 'apply']),
  stx: (dir) => {
    put(dir, 'other/o2', 'w\n');
    step(dir, ['stash', 'push', '-q']);
    put(dir, 'other/o2', 'm\n');
    step(dir, ['commit', '-qam', 'm3'], ['stash', 'apply']);
  },
  am: (dir, root) => {
    const patch = path.join(root, 'am.patch');
    writeFileSync(patch, gitOut(dir, ['format-patch', '-1', 'x', '--stdout']));
    step(dir, ['am', '-3', patch]);
  },
  co: (dir) => {
    put(dir, 'c', 'wt\n');
    step(dir, ['checkout', '-m', 'x']);
  },
  cp: (dir) => step(dir, ['cherry-pick', 'x']),
  rv: (dir) => step(dir, ['revert', '--no-edit', 'HEAD~1']),
  mg: (dir) => step(dir, ['merge', '--no-edit', 'x']),
  rb: (dir) => step(dir, ['checkout', '-q', 'x'], ['rebase', 'main']),
  seq: (dir) => step(dir, ['cherry-pick', 'x', 'u3']),
  rba: (dir) => step(dir, ['checkout', '-q', 'x'], ['rebase', '--apply', 'main']),
  mas: (dir) => {
    put(dir, 'keep', 'dirty\n');
    step(dir, ['merge', '--autostash', '--no-edit', 'x']);
  },
  cpr: (dir, root) => resolved(dir, root, 'cp'),
  rvr: (dir, root) => resolved(dir, root, 'rv'),
  mgr: (dir, root) => resolved(dir, root, 'mg'),
  rbr: (dir, root) => resolved(dir, root, 'rb'),
  sequenceDone: (dir, root) => resolved(dir, root, 'seq'),
  squashDone: (dir) => {
    step(dir, ['merge', '--squash', 'x']);
    resolveC(dir);
  },
  applyDone: (dir, root) => resolved(dir, root, 'rba'),
  amr: (dir, root) => resolved(dir, root, 'am'),
  sequenceBare: (dir, root) => {
    resolved(dir, root, 'seq');
    step(dir, ['update-ref', '-d', 'CHERRY_PICK_HEAD']);
    rmSync(path.join(dir, '.git', 'MERGE_MSG'), { force: true });
  },
  bis: (dir) => step(dir, ['bisect', 'start']),
  autoMergeLeft: (dir, root) => {
    resolved(dir, root, 'mg');
    for (const name of ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG'])
      rmSync(path.join(dir, '.git', name), { force: true });
  },
  asr: (dir, root) => {
    resolved(dir, root, 'mas');
    for (const name of ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG'])
      rmSync(path.join(dir, '.git', name), { force: true });
  },
};

function resolved(dir: string, root: string, state: StateName): void {
  STATE_COMMANDS[state](dir, root);
  resolveC(dir);
}

const built = new Map<string, string>();

export const buildState = (root: StateRoot, state: StateName): string => {
  const key = `${root.root}:${state}`;
  const known = built.get(key);
  if (known !== undefined) return known;
  const dir = path.join(root.root, 'states', state);
  cpSync(path.join(root.root, 'template'), dir, { recursive: true });
  STATE_COMMANDS[state](dir, root.root);
  built.set(key, dir);
  return dir;
};

export const twinsOf = (root: StateRoot, state: StateName, label: string): Twins => {
  const source = buildState(root, state);
  const rows = path.join(root.root, 'rows', label);
  const gitDir = path.join(rows, 'git-x');
  const tsDir = path.join(rows, 'ts-x');
  for (const dir of [gitDir, tsDir]) cpSync(source, dir, { recursive: true });
  step(tsDir, ['remote', 'set-url', 'origin', PEER_URL]);
  return { gitDir, tsDir };
};

/** `update-index --refresh` in both copies; a path left unmerged makes it exit non-zero, which is fine. */
export const refreshTwins = (twins: Twins): void => {
  for (const dir of [twins.gitDir, twins.tsDir]) gitRun(dir, ['update-index', '-q', '--refresh']);
};

const SPARSE_PATHS_HEADER =
  'warning: The following paths are unmerged and were left despite sparse patterns:';

/** The paths git lists, tab-indented, under its unmerged-and-left warning. */
export const sparseWarning = (stderr: string): ReadonlyArray<string> => {
  const lines = stderr.split('\n');
  const header = lines.indexOf(SPARSE_PATHS_HEADER);
  if (header === -1) return [];
  const listed = lines.slice(header + 1);
  const end = listed.findIndex((line) => !line.startsWith('\t'));
  return (end === -1 ? listed : listed.slice(0, end)).map((line) => line.slice(1));
};

const MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'AUTO_MERGE',
  'ORIG_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'MERGE_AUTOSTASH',
  'SQUASH_MSG',
  'FETCH_HEAD',
  'REBASE_HEAD',
  'BISECT_LOG',
  'BISECT_START',
] as const;
const STATE_DIRECTORIES = ['sequencer', 'rebase-merge', 'rebase-apply'] as const;

const modeClassOf = (file: string): string => {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink()) return `link ${readlinkSync(file)}`;
  return stat.mode & 0o111 ? 'executable' : 'file';
};

const filesUnder = (dir: string, skip: ReadonlyArray<string> = []): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true })
    .filter(({ name }) => !skip.includes(name))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? filesUnder(full) : [full];
    })
    .sort();

const treeOf = (dir: string, base: string, skip: ReadonlyArray<string> = []) =>
  existsSync(dir)
    ? filesUnder(dir, skip).map((file) => ({
        path: path.relative(base, file),
        mode: modeClassOf(file),
        text: readFileSync(file, 'utf8'),
      }))
    : [];

const bytesOrAbsent = (file: string): string | null =>
  existsSync(file) ? readFileSync(file, 'utf8') : null;

const refsOf = (dir: string) => ({
  head: gitOut(dir, ['rev-parse', 'HEAD']),
  parents: gitOut(dir, ['log', '-1', '--format=%P', 'HEAD']),
  commit: gitOut(dir, ['cat-file', 'commit', 'HEAD']),
  symbolic: gitOut(dir, ['symbolic-ref', '-q', 'HEAD']),
  refs: gitOut(dir, ['for-each-ref', '--format=%(refname) %(objectname)']),
  stashes: gitOut(dir, ['stash', 'list', '--format=%H %gs']),
});

const sparseConfigOf = (dir: string) => ({
  patterns: bytesOrAbsent(path.join(dir, '.git', 'info', 'sparse-checkout')),
  worktreeConfig: bytesOrAbsent(path.join(dir, '.git', 'config.worktree')),
  settings: gitOut(dir, ['config', '--get-regexp', '^(extensions\\.|core\\.sparse)']),
});

/** The comparison record: everything a refused merge or pull must leave as it found it. */
export const stateDump = (dir: string) => ({
  files: treeOf(dir, dir, ['.git']),
  index: gitOut(dir, ['ls-files', '-s', '-v']),
  ...refsOf(dir),
  sparse: sparseConfigOf(dir),
  markers: Object.fromEntries(
    MARKERS.map((name) => [name, bytesOrAbsent(path.join(dir, '.git', name))]),
  ),
  stateDirectories: STATE_DIRECTORIES.map((name) =>
    treeOf(path.join(dir, '.git', name), path.join(dir, '.git')),
  ),
});
