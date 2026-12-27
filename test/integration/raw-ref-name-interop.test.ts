/**
 * Cross-tool interop — ref names git orders and stores by byte, bytes outside UTF-8 included.
 *
 * @proves
 *   surface:        branch
 *   bucket:         cross-tool-interop
 *   unique:         a ref name keeps its bytes and git's order through every tsgit command
 *   interopSurface: branch, looseRef, reftable
 */
// cspell:words AUTOCOMPACTION
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { clone } from '../../src/application/commands/clone.js';
import { fetch } from '../../src/application/commands/fetch.js';
import { pull } from '../../src/application/commands/pull.js';
import { push } from '../../src/application/commands/push.js';
import { readConfig } from '../../src/application/primitives/config-read.js';
import { disposePackRegistry } from '../../src/application/primitives/read-object.js';
import { getRefStore } from '../../src/application/primitives/ref-store.js';
import { renameConfigSection } from '../../src/application/primitives/update-config.js';
import { updateRef } from '../../src/application/primitives/update-ref.js';
import type { TsgitError } from '../../src/domain/error.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport, protocolV2BackendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, runGit, runGitBytes, tryRunGitWithExit } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

type Backend = 'files' | 'reftable';

const BACKENDS: ReadonlyArray<Backend> = ['files', 'reftable'];

const POSIX = process.platform !== 'win32';
/** On files only Linux has a path for a raw name. */
const RAW_NAME_BACKENDS = BACKENDS.filter(
  (backend) => backend === 'reftable' || process.platform === 'linux',
);
const EPOCH_MILLIS = 1_700_000_000_000;

const ROW_TIMEOUT = 60_000;
const WIDE_A = '\uFF21';
const EMOJI = '\u{1F600}';

const root = mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-ref-name-'));
let made = 0;

const initRepo = (backend: Backend): string => {
  made += 1;
  const dir = path.join(root, `r${made}`);
  runGit(['init', '-q', '-b', 'main', `--ref-format=${backend}`, dir], { env: DATED_ENV });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  return dir;
};

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

/** Node's own copy reads a file name as text, and would lose a byte that is not UTF-8. */
const copyRepository = (from: string, to: string): void => {
  if (POSIX) execFileSync('cp', ['-R', from, to]);
  else cpSync(from, to, { recursive: true });
};

/** Under the clock git's fixtures use, so both tools write the same commits. */
const withRepository = async <T>(
  dir: string,
  use: (repo: Repository) => Promise<T>,
): Promise<T> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH_MILLIS);
  try {
    const repo = await openRepository({ cwd: dir });
    try {
      return await use(repo);
    } finally {
      await repo.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
};

/** Node cannot pass a raw byte in `argv`; `$(printf '\351')` in a shell can. */
const shell = (dir: string, script: string): void => {
  execFileSync('sh', ['-c', script], { cwd: dir, env: DATED_ENV });
};

/** A shell word for the bytes `printf` reads from `octal`. */
const raw = (octal: string): string => `"$(printf '${octal}')"`;

const tablesOf = (dir: string): ReadonlyArray<string> =>
  readFileSync(path.join(dir, '.git/reftable/tables.list'), 'utf8').trim().split('\n');

/** Two tables: every branch in the older one, the deletion of the emoji one in the newer. */
const seedDeletionInNewerTable = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'branch', WIDE_A);
  git(dir, 'branch', EMOJI);
  git(dir, 'pack-refs');
  runGit(['-C', dir, 'branch', '-q', '-D', EMOJI], {
    env: { ...DATED_ENV, GIT_TEST_REFTABLE_AUTOCOMPACTION: 'false' },
  });
};

const branchNamesOf = (dir: string): string =>
  latin1(runGitBytes(['-C', dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/']));

const branchNamesListedBy = async (dir: string): Promise<string> => {
  const { branches } = await withRepository(dir, (repo) => repo.branch.list());
  return latin1(encodeEscaped(branches.map(({ name }) => `${name}\n`).join('')));
};

const idOf = (dir: string, rev: string): string => git(dir, 'rev-parse', '--verify', rev).trim();

/** One commit on main, and a branch on it under each of the two names. */
const seedWideBranches = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'branch', WIDE_A);
  git(dir, 'branch', EMOJI);
};

/** Every ref with its id and target, HEAD, and the refs that have a log: one character per byte. */
const refsOf = (dir: string): Readonly<Record<string, string>> => {
  const read = (...args: ReadonlyArray<string>): string =>
    latin1(runGitBytes(['-C', dir, ...args]));
  return {
    refs: read('for-each-ref', '--format=%(refname) %(objectname) %(symref)'),
    head: read('rev-parse', '--symbolic-full-name', 'HEAD') + read('rev-parse', 'HEAD'),
    logged: read('reflog', 'list'),
  };
};

/** Every entry of every log, ids, times, identities and messages: one character per byte. */
const logsOf = (dir: string): string =>
  latin1(
    runGitBytes([
      '-C',
      dir,
      'log',
      '-g',
      '--date=raw',
      '--format=%gD%x00%H%x00%gn%x00%ge%x00%gs',
      'HEAD',
      '--all',
    ]),
  );

interface Row {
  readonly label: string;
  readonly seed: (dir: string) => void;
  readonly theirs: (dir: string) => void;
  readonly ours: (repo: Repository, dir: string) => Promise<unknown>;
}

/** Two copies of one seeded repository: one for git to change, one for tsgit. */
const twinsOf = (
  seed: Row['seed'],
  backend: Backend,
): { readonly theirs: string; readonly ours: string } => {
  const theirs = initRepo(backend);
  seed(theirs);
  const ours = `${theirs}-ts`;
  copyRepository(theirs, ours);
  return { theirs, ours };
};

const runRow = async (
  row: Row,
  backend: Backend = 'reftable',
): Promise<{ readonly theirs: string; readonly ours: string }> => {
  const { theirs, ours } = twinsOf(row.seed, backend);
  row.theirs(theirs);
  await withRepository(ours, (repo) => row.ours(repo, ours));
  return { theirs, ours };
};

/** main at two commits; `caf\xE8` at the first, `caf\xE9` and other at the second. */
const seedRawBranches = (dir: string): void => {
  write(dir, 'c', 'one\n');
  commitAll(dir, 'one');
  write(dir, 'c', 'two\n');
  commitAll(dir, 'two');
  shell(
    dir,
    `git branch ${raw('caf\\350')} HEAD~1 && git branch ${raw('caf\\351')} && git branch other`,
  );
};

const seededWith =
  (script: string): Row['seed'] =>
  (dir) => {
    seedRawBranches(dir);
    shell(dir, script);
  };

const RAW = 'caf\uDCE9';
/** A branch named by the three bytes of U+FFFD itself. */
const REPLACED = 'caf\uFFFD';
const seedReplacedBeside = seededWith(`git branch ${raw('caf\\357\\277\\275')}`);

const OTHER_WRITES: ReadonlyArray<Row> = [
  {
    label: 'a pack of the refs',
    seed: seedRawBranches,
    theirs: (dir) => git(dir, 'pack-refs', '--all'),
    ours: (repo) => repo.packRefs(),
  },
  {
    label: 'a branch created',
    seed: seedRawBranches,
    theirs: (dir) => git(dir, 'branch', 'topic'),
    ours: (repo) => repo.branch.create({ name: 'topic' }),
  },
  {
    label: 'a commit on main',
    seed: seedRawBranches,
    theirs: (dir) => git(dir, 'commit', '-q', '--allow-empty', '-m', 'three'),
    ours: (repo) => repo.commit({ message: 'three', allowEmpty: true }),
  },
  {
    label: 'another branch deleted',
    seed: seedRawBranches,
    theirs: (dir) => git(dir, 'branch', '-q', '-D', 'other'),
    ours: (repo) => repo.branch.delete({ name: 'other' }),
  },
  {
    label: 'an entry of the log of main deleted',
    seed: seedRawBranches,
    theirs: (dir) => git(dir, 'reflog', 'delete', 'main@{0}'),
    ours: (repo) => repo.reflog({ action: 'delete', ref: 'main', index: 0 }),
  },
];

const RAW_BRANCH_WRITES: ReadonlyArray<Row> = [
  {
    label: 'a checkout of it and a commit',
    seed: seedRawBranches,
    theirs: (dir) =>
      shell(dir, `git checkout -q ${raw('caf\\351')} && git commit -q --allow-empty -m c`),
    ours: async (repo) => {
      await repo.checkout({ rev: RAW });
      await repo.commit({ message: 'c', allowEmpty: true });
    },
  },
  {
    label: 'a deletion of it',
    seed: seedRawBranches,
    theirs: (dir) => shell(dir, `git branch -q -D ${raw('caf\\351')}`),
    ours: (repo) => repo.branch.delete({ name: RAW }),
  },
  {
    label: 'a rename of it',
    seed: seedRawBranches,
    theirs: (dir) => shell(dir, `git branch -m ${raw('caf\\351')} renamed`),
    ours: (repo) => repo.branch.rename({ from: RAW, to: 'renamed' }),
  },
  {
    label: 'a rename to a raw name',
    seed: seedRawBranches,
    theirs: (dir) => shell(dir, `git branch -m other ${raw('oth\\351')}`),
    ours: (repo) => repo.branch.rename({ from: 'other', to: 'oth\uDCE9' }),
  },
  {
    label: 'an update through a symref to it',
    seed: seededWith(`git symbolic-ref refs/heads/link refs/heads/${raw('caf\\351')}`),
    theirs: (dir) => git(dir, 'update-ref', 'refs/heads/link', 'HEAD~1'),
    ours: (repo, dir) =>
      repo.primitives.updateRef('refs/heads/link' as RefName, idOf(dir, 'HEAD~1') as ObjectId, {
        reflogMessage: 'move',
      }),
  },
  {
    label: 'a tag of a raw name',
    seed: seedRawBranches,
    theirs: (dir) => shell(dir, `git tag ${raw('v\\351')}`),
    ours: (repo) => repo.tag.create({ name: 'v\uDCE9' }),
  },
  {
    label: 'a pack of the refs and its deletion, a branch named U+FFFD beside it',
    seed: seedReplacedBeside,
    theirs: (dir) => shell(dir, `git pack-refs --all && git branch -q -D ${raw('caf\\351')}`),
    ours: async (repo) => {
      await repo.packRefs();
      await repo.branch.delete({ name: RAW });
    },
  },
  {
    label: 'a pack of the refs and the deletion of the branch named U+FFFD beside it',
    seed: seedReplacedBeside,
    theirs: (dir) =>
      shell(dir, `git pack-refs --all && git branch -q -D ${raw('caf\\357\\277\\275')}`),
    ours: async (repo) => {
      await repo.packRefs();
      await repo.branch.delete({ name: REPLACED });
    },
  },
];

/** main at two commits on the files backend; `caf\xE8` at the first and `caf\xE9` and other at
 *  the second, written straight into `packed-refs`: macOS cannot create their loose files. */
const seedPackedRawBranches = (dir: string): void => {
  write(dir, 'c', 'one\n');
  commitAll(dir, 'one');
  write(dir, 'c', 'two\n');
  commitAll(dir, 'two');
  const one = idOf(dir, 'HEAD~1');
  const two = idOf(dir, 'HEAD');
  const packed = `# pack-refs with: peeled fully-peeled sorted \n${one} refs/heads/caf\xe8\n${two} refs/heads/caf\xe9\n${two} refs/heads/other\n`;
  writeFileSync(path.join(dir, '.git', 'packed-refs'), Buffer.from(packed, 'latin1'));
};

const packedSeededWith =
  (script: string): Row['seed'] =>
  (dir) => {
    seedPackedRawBranches(dir);
    shell(dir, script);
  };

const gitFileOf = (dir: string, file: string): string =>
  latin1(readFileSync(path.join(dir, '.git', file)));

/** The refs, plus the bytes of `packed-refs` and `HEAD`. */
const filesStateOf = (dir: string): Readonly<Record<string, string>> => ({
  ...refsOf(dir),
  packedRefs: gitFileOf(dir, 'packed-refs'),
  headFile: gitFileOf(dir, 'HEAD'),
});

/** What a refused command leaves behind: refs, index, work tree, `HEAD` and `ORIG_HEAD`. */
const refusedStateOf = (dir: string): Readonly<Record<string, string | boolean>> => ({
  ...filesStateOf(dir),
  status: latin1(runGitBytes(['-C', dir, 'status', '--porcelain'])),
  origHead: existsSync(path.join(dir, '.git', 'ORIG_HEAD')),
});

/** One commit on main, and HEAD on a loose `caf\xE9` git wrote beside it. */
const seedRawHead = (dir: string): void => {
  write(dir, 'c', 'one\n');
  commitAll(dir, 'one');
  shell(dir, `git checkout -q -b ${raw('caf\\351')}`);
};

const PACKED_WRITES: ReadonlyArray<Row> = [
  {
    label: 'a pack of the refs',
    seed: seedPackedRawBranches,
    theirs: (dir) => git(dir, 'pack-refs', '--all'),
    ours: (repo) => repo.packRefs(),
  },
  {
    label: 'a pack of the refs and the deletion of another packed branch',
    seed: seedPackedRawBranches,
    theirs: (dir) => shell(dir, 'git pack-refs --all && git branch -q -D other'),
    ours: async (repo) => {
      await repo.packRefs();
      await repo.branch.delete({ name: 'other' });
    },
  },
  {
    label: 'another packed branch deleted',
    seed: seedPackedRawBranches,
    theirs: (dir) => git(dir, 'branch', '-q', '-D', 'other'),
    ours: (repo) => repo.branch.delete({ name: 'other' }),
  },
  {
    label: 'an entry of the log of main deleted',
    seed: seedPackedRawBranches,
    theirs: (dir) => git(dir, 'reflog', 'delete', 'main@{0}'),
    ours: (repo) => repo.reflog({ action: 'delete', ref: 'main', index: 0 }),
  },
  {
    label: 'a commit on main',
    seed: seedPackedRawBranches,
    theirs: (dir) => git(dir, 'commit', '-q', '--allow-empty', '-m', 'three'),
    ours: (repo) => repo.commit({ message: 'three', allowEmpty: true }),
  },
  {
    label: 'a checkout of a raw branch',
    seed: seedPackedRawBranches,
    theirs: (dir) => shell(dir, `git checkout -q ${raw('caf\\351')}`),
    ours: (repo) => repo.checkout({ rev: RAW }),
  },
  {
    label: 'a checkout of the previous, raw branch',
    seed: packedSeededWith(`git checkout -q ${raw('caf\\351')} && git checkout -q main`),
    theirs: (dir) => git(dir, 'checkout', '-q', '-'),
    ours: (repo) => repo.checkout({ rev: '-' }),
  },
  {
    label: 'a pack of the refs, a loose branch named U+FFFD beside a raw one',
    seed: packedSeededWith(`git branch ${raw('caf\\357\\277\\275')} HEAD~1`),
    theirs: (dir) => git(dir, 'pack-refs', '--all'),
    ours: (repo) => repo.packRefs(),
  },
];

/** The exit status of a git script that is meant to fail. */
const exitOf = (dir: string, script: string): number => {
  try {
    execFileSync('sh', ['-c', script], { cwd: dir, env: DATED_ENV, stdio: 'pipe' });
    return 0;
  } catch (err) {
    return (err as { readonly status: number }).status;
  }
};

const refusalOf = async (dir: string, use: (repo: Repository) => Promise<unknown>) => {
  try {
    await withRepository(dir, use);
  } catch (err) {
    return (err as TsgitError).data;
  }
  return expect.unreachable();
};

const REFUSAL = {
  code: 'UNSUPPORTED_OPERATION',
  operation: 'write a loose ref',
  reason: 'the ref name holds a byte that is not UTF-8',
};

interface RefusedRow {
  readonly label: string;
  readonly seed: Row['seed'];
  readonly theirs: string;
  readonly ours: (repo: Repository, dir: string) => Promise<unknown>;
}

const onRawBranch = (octal: string): Row['seed'] =>
  packedSeededWith(`git checkout -q ${raw(octal)}`);

const REFUSED_WRITES: ReadonlyArray<RefusedRow> = [
  {
    label: 'an update through a symref to a raw branch',
    seed: packedSeededWith(`git symbolic-ref refs/heads/sym refs/heads/${raw('caf\\351')}`),
    theirs: 'git update-ref refs/heads/sym HEAD~1',
    ours: (repo, dir) =>
      repo.primitives.updateRef('refs/heads/sym' as RefName, idOf(dir, 'HEAD~1') as ObjectId, {
        reflogMessage: 'move',
      }),
  },
  {
    label: 'a commit on a raw branch',
    seed: onRawBranch('caf\\351'),
    theirs: 'git commit -q --allow-empty -m c',
    ours: (repo) => repo.commit({ message: 'c', allowEmpty: true }),
  },
  {
    label: 'an update of a raw branch',
    seed: seedPackedRawBranches,
    theirs: `git update-ref refs/heads/${raw('caf\\351')} HEAD~1`,
    ours: (repo, dir) =>
      repo.primitives.updateRef(`refs/heads/${RAW}` as RefName, idOf(dir, 'HEAD~1') as ObjectId, {
        reflogMessage: 'move',
      }),
  },
  {
    label: 'a branch of a new raw name',
    seed: seedPackedRawBranches,
    theirs: `git branch ${raw('new\\351')}`,
    ours: (repo) => repo.branch.create({ name: 'new\uDCE9' }),
  },
  {
    label: 'a tag of a raw name',
    seed: seedPackedRawBranches,
    theirs: `git tag ${raw('v\\351')}`,
    ours: (repo) => repo.tag.create({ name: 'v\uDCE9' }),
  },
  {
    label: 'a deletion of a raw branch',
    seed: seedPackedRawBranches,
    theirs: `git branch -q -D ${raw('caf\\351')}`,
    ours: (repo) => repo.branch.delete({ name: RAW }),
  },
  {
    label: 'a fast-forward merge on a raw branch',
    seed: onRawBranch('caf\\350'),
    theirs: 'git merge -q main',
    ours: (repo) => repo.merge.run({ rev: 'main' }),
  },
  {
    label: 'a hard reset on a raw branch',
    seed: onRawBranch('caf\\350'),
    theirs: 'git reset -q --hard main',
    ours: (repo) => repo.reset({ mode: 'hard', rev: 'main' }),
  },
];

/** One commit on main tracking `origin`, whose `main` is loose and logged. */
const seedTrackingMain = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'remote', 'add', 'origin', '../elsewhere');
  git(dir, 'update-ref', '-m', 'seed', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'config', 'branch.main.remote', 'origin');
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
};

/** Beside it, `origin/caf\xE9` in `packed-refs`: macOS cannot create its loose file. */
const seedPackedRawTracking = (dir: string): void => {
  seedTrackingMain(dir);
  const packed = `# pack-refs with: peeled fully-peeled sorted \n${idOf(dir, 'HEAD')} refs/remotes/origin/caf\xe9\n`;
  writeFileSync(path.join(dir, '.git', 'packed-refs'), Buffer.from(packed, 'latin1'));
};

const lockFilesOf = (dir: string): ReadonlyArray<string> =>
  readdirSync(path.join(dir, '.git'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.lock'))
    .sort();

/** What a refused rename leaves behind: refs, `HEAD`, every log entry, config and lock files. */
const renameStateOf = (dir: string): Readonly<Record<string, unknown>> => ({
  ...refsOf(dir),
  logs: logsOf(dir),
  config: gitFileOf(dir, 'config'),
  headFile: gitFileOf(dir, 'HEAD'),
  packedRefs: gitFileOf(dir, 'packed-refs'),
  locks: lockFilesOf(dir),
});

const REFUSED_RENAMES: ReadonlyArray<RefusedRow> = [
  {
    label: 'a rename of a raw branch',
    seed: seedPackedRawBranches,
    theirs: `git branch -m ${raw('caf\\351')} plain`,
    ours: (repo) => repo.branch.rename({ from: RAW, to: 'plain' }),
  },
  {
    label: 'a rename of main to a raw name',
    seed: seedPackedRawBranches,
    theirs: `git branch -m main ${raw('m\\351')}`,
    ours: (repo) => repo.branch.rename({ from: 'main', to: 'm\uDCE9' }),
  },
  {
    label: 'a rename of a remote with a raw tracking ref',
    seed: seedPackedRawTracking,
    theirs: 'git remote rename origin up',
    ours: (repo) => repo.remote.rename({ from: 'origin', to: 'up' }),
  },
];

const RAW_REMOTE_RENAME: Row = {
  label: 'a rename of its remote',
  seed: (dir) => {
    seedTrackingMain(dir);
    shell(dir, `git update-ref -m seed refs/remotes/origin/${raw('caf\\351')} HEAD`);
  },
  theirs: (dir) => git(dir, 'remote', 'rename', 'origin', 'up'),
  ours: (repo) => repo.remote.rename({ from: 'origin', to: 'up' }),
};

const PUSH_URL = 'https://example.com/peer.git';

/** A work repository with raw branch and tag names, whose `pre-push` hook keeps what it is fed. */
const seedPushWork = (backend: Backend = 'reftable'): string => {
  const work = initRepo(backend);
  seedRawBranches(work);
  shell(work, `git tag ${raw('v\\351')}`);
  git(work, 'remote', 'add', 'origin', PUSH_URL);
  const hook = path.join(work, '.git/hooks/pre-push');
  writeFileSync(hook, '#!/bin/sh\ncat > "$(git rev-parse --git-dir)/fed"\n');
  chmodSync(hook, 0o755);
  return work;
};

/** A bare peer holding every branch and tag of `work`, served from the `peers` directory. */
const seedPeer = (work: string, peers: string): string => {
  const peer = path.join(peers, 'peer.git');
  runGit(['init', '-q', '--bare', '-b', 'main', '--ref-format=reftable', peer], { env: DATED_ENV });
  git(peer, 'config', 'http.receivepack', 'true');
  git(work, 'push', '-q', '--no-verify', '--all', peer);
  git(work, 'push', '-q', '--no-verify', '--tags', peer);
  return peer;
};

interface PushRow {
  readonly label: string;
  readonly refspec: string;
  /** The same refspec as shell words. */
  readonly words: string;
}

const RAW_PUSHES: ReadonlyArray<PushRow> = [
  {
    label: 'a push to a raw name',
    refspec: 'HEAD:refs/heads/n\uDCE9',
    words: `HEAD:refs/heads/${raw('n\\351')}`,
  },
  {
    label: 'a deletion of a raw name',
    refspec: ':refs/heads/caf\uDCE8',
    words: `:refs/heads/${raw('caf\\350')}`,
  },
];

/** git pushes from one work repository to its peer, tsgit from a copy to a copy. */
const runPush = async (row: PushRow) => {
  const theirs = seedPushWork();
  const ours = `${theirs}-ts`;
  copyRepository(theirs, ours);
  const theirPeer = seedPeer(theirs, `${theirs}-peers`);
  const ourPeers = `${ours}-peers`;
  const ourPeer = seedPeer(ours, ourPeers);
  shell(theirs, `git push -q "${theirPeer}" ${row.words}`);
  await withRepository(ours, (repo) =>
    push(
      { ...repo.ctx, transport: backendTransport(ourPeers) },
      { remote: 'origin', refspecs: [row.refspec] },
    ),
  );
  return { theirs, ours, theirPeer, ourPeer };
};

const fedToHook = (work: string): string => latin1(readFileSync(path.join(work, '.git/fed')));

const PROTOCOLS = [
  { protocol: 0, transportOf: backendTransport },
  { protocol: 2, transportOf: protocolV2BackendTransport },
];

interface Fetched {
  readonly refs: string;
  readonly fetchHead: string;
}

const fetchedStateOf = (dir: string): Fetched => ({
  refs: latin1(
    runGitBytes(['-C', dir, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)']),
  ),
  fetchHead: gitFileOf(dir, 'FETCH_HEAD'),
});

/** git and tsgit each fetch twice, into an empty repository, from a peer of raw names. */
const runFetch = async (
  { protocol, transportOf }: (typeof PROTOCOLS)[number],
  backend: Backend,
) => {
  const work = seedPushWork();
  const peers = `${work}-peers`;
  const peer = seedPeer(work, peers);
  const [theirs, ours] = [initRepo(backend), initRepo(backend)];
  for (const dir of [theirs, ours]) git(dir, 'remote', 'add', 'origin', PUSH_URL);
  const gitFetch = (): Fetched => {
    git(
      theirs,
      '-c',
      `protocol.version=${protocol}`,
      '-c',
      `url.${peer}.insteadOf=${PUSH_URL}`,
      'fetch',
      '-q',
      'origin',
    );
    const state = fetchedStateOf(theirs);
    // git records the url `insteadOf` gave it.
    const peerUrl = peer.slice(0, -'.git'.length);
    return { ...state, fetchHead: state.fetchHead.replaceAll(peerUrl, PUSH_URL.slice(0, -4)) };
  };
  const tsgitFetch = async (): Promise<Fetched> => {
    await withRepository(ours, (repo) =>
      fetch({ ...repo.ctx, transport: transportOf(peers) }, { remote: 'origin' }),
    );
    return fetchedStateOf(ours);
  };
  const first = { theirs: gitFetch(), ours: await tsgitFetch() };
  return { first, second: { theirs: gitFetch(), ours: await tsgitFetch() } };
};

interface TrackingRow {
  readonly label: string;
  /** Scripts run in the peer before the clone, and after it. */
  readonly cloned: string;
  readonly changed: string;
  readonly prune: boolean;
  /** Run in both clones before their fetch. */
  readonly inClone?: string;
}

interface RefusedTrackingRow extends TrackingRow {
  readonly gitExit: number;
  readonly outcome: unknown;
}

const MOVE_MAIN =
  'git update-ref refs/heads/main "$(git commit-tree -p main -m two "main^{tree}")"';

const peerBranch = (name: string): string => `git update-ref refs/heads/${name} main`;

const peerDeletion = (name: string): string => `git update-ref -d refs/heads/${name}`;

/** A raw byte below a component longer than any POSIX file system names. */
const LONG_RAW = `${'x'.repeat(300)}/${raw('\\377')}`;

const FILES_FETCHES: ReadonlyArray<RefusedTrackingRow> = [
  {
    label: 'a fetch of new raw names',
    cloned: 'true',
    changed: `${MOVE_MAIN} && ${peerBranch(raw('caf\\351'))} && git tag v1 main`,
    prune: false,
    gitExit: 255,
    outcome: REFUSAL,
  },
  {
    label: 'a fetch whose raw names are up to date',
    cloned: peerBranch(raw('caf\\351')),
    changed: MOVE_MAIN,
    prune: false,
    gitExit: 0,
    outcome: 'done',
  },
  {
    label: 'a fetch whose raw name below a long component is up to date',
    cloned: peerBranch(LONG_RAW),
    changed: MOVE_MAIN,
    prune: false,
    gitExit: 0,
    outcome: 'done',
  },
  {
    label: 'a fetch that moves a raw name below a long component',
    cloned: peerBranch(LONG_RAW),
    changed: `${MOVE_MAIN} && ${peerBranch(LONG_RAW)}`,
    prune: false,
    gitExit: 255,
    outcome: REFUSAL,
  },
  {
    label: 'a pruning fetch whose stale raw name is below a long component',
    cloned: peerBranch(LONG_RAW),
    changed: `${peerDeletion(LONG_RAW)} && ${MOVE_MAIN}`,
    prune: true,
    gitExit: 1,
    outcome: expect.objectContaining({ code: 'PATH_TOO_LONG' }),
  },
  {
    label: 'a pruning fetch of a stale raw name',
    cloned: `${peerBranch(raw('caf\\350'))} && ${peerBranch('old')}`,
    changed: `${peerDeletion(raw('caf\\350'))} && ${peerDeletion('old')} && ${MOVE_MAIN}`,
    prune: true,
    gitExit: 1,
    outcome: REFUSAL,
  },
  {
    label: 'a pruning fetch of a stale raw name into a clone without a remote HEAD',
    cloned: peerBranch(raw('caf\\350')),
    changed: `${peerDeletion(raw('caf\\350'))} && ${MOVE_MAIN}`,
    prune: true,
    inClone: 'git symbolic-ref -d refs/remotes/origin/HEAD',
    gitExit: 1,
    outcome: REFUSAL,
  },
  {
    label: 'a pruning fetch with nothing stale into a clone without a remote HEAD',
    cloned: 'true',
    changed: MOVE_MAIN,
    prune: true,
    inClone: 'git symbolic-ref -d refs/remotes/origin/HEAD',
    gitExit: 0,
    outcome: 'done',
  },
  {
    label: 'a pruning fetch of a new raw name',
    cloned: peerBranch('old'),
    changed: `${peerDeletion('old')} && ${MOVE_MAIN} && ${peerBranch(raw('caf\\351'))}`,
    prune: true,
    gitExit: 255,
    outcome: REFUSAL,
  },
];

/** A component longer than any POSIX file system names. */
const LONG_NAME = 'x'.repeat(300);

const LONG_REFUSAL = expect.objectContaining({ code: 'PATH_TOO_LONG' });

/** Moved below a long component, a raw name with a path is a plain one: tsgit stores the refs before it, git none. */
const isRefusedAsPlain = (row: RefusedTrackingRow): boolean =>
  row.outcome === REFUSAL && row.cloned.includes(LONG_RAW);

/** The rows of a host that cannot name the byte, on one that can. */
const NAMED_FETCHES: ReadonlyArray<RefusedTrackingRow> = [
  ...FILES_FETCHES.filter((row) => !isRefusedAsPlain(row)).map((row) =>
    row.outcome === REFUSAL ? { ...row, gitExit: 0, outcome: 'done' } : row,
  ),
  {
    label: 'a pruning fetch whose stale raw name is loose, alone in a raw directory',
    cloned: peerBranch(`${raw('d\\351')}/${raw('n\\350')}`),
    changed: `${peerDeletion(`${raw('d\\351')}/${raw('n\\350')}`)} && ${MOVE_MAIN}`,
    inClone: `r=refs/remotes/origin/${raw('d\\351')}/${raw('n\\350')} && git update-ref -d "$r" && git update-ref -m seed "$r" HEAD`,
    prune: true,
    gitExit: 0,
    outcome: 'done',
  },
];

/** The tracking refs of a clone git packed, in no loose directory once its remote HEAD is gone. */
const UNLOOSE_TRACKING =
  'rm .git/refs/remotes/origin/HEAD && rmdir .git/refs/remotes/origin && git config branch.main.remote origin';

const LONG_PRUNES: ReadonlyArray<RefusedTrackingRow> = [
  {
    label: 'a pruning fetch of a stale name too long for a path and two others, all packed',
    cloned: [LONG_NAME, 'a', 'z'].map(peerBranch).join(' && '),
    changed: [...[LONG_NAME, 'a', 'z'].map(peerDeletion), MOVE_MAIN].join(' && '),
    prune: true,
    inClone: UNLOOSE_TRACKING,
    gitExit: 1,
    outcome: LONG_REFUSAL,
  },
  {
    label: 'a pruning fetch of a packed stale name too long for a path and a loose one',
    cloned: [LONG_NAME, 'a'].map(peerBranch).join(' && '),
    changed: [...[LONG_NAME, 'a'].map(peerDeletion), MOVE_MAIN].join(' && '),
    prune: true,
    inClone: `${UNLOOSE_TRACKING} && git update-ref refs/remotes/origin/b HEAD`,
    gitExit: 1,
    outcome: LONG_REFUSAL,
  },
  {
    label: 'a pruning fetch of two packed stale names in no directory',
    cloned: ['a', 'z/deep'].map(peerBranch).join(' && '),
    changed: [...['a', 'z/deep'].map(peerDeletion), MOVE_MAIN].join(' && '),
    prune: true,
    inClone: UNLOOSE_TRACKING,
    gitExit: 0,
    outcome: 'done',
  },
];

/** `origin` with three packed tracking refs in no directory, one too long for a path. */
const seedLongTracking = (dir: string): void => {
  seedTrackingMain(dir);
  const tip = idOf(dir, 'HEAD');
  shell(dir, 'rm .git/refs/remotes/origin/main && rmdir .git/refs/remotes/origin');
  const packed = ['a', LONG_NAME, 'z'].map((name) => `${tip} refs/remotes/origin/${name}\n`);
  write(
    path.join(dir, '.git'),
    'packed-refs',
    `# pack-refs with: peeled fully-peeled sorted \n${packed.sort().join('')}`,
  );
};

interface LongPushRow {
  readonly label: string;
  /** Run in the pushing repository once the peer holds its branches. */
  readonly changed: string;
  readonly refspecs: ReadonlyArray<string>;
  readonly isLeased?: true;
  readonly gitExit: number;
}

const COMMIT_ON_MAIN = 'git commit -q --allow-empty -m two';

/** Its tracking ref stays behind, in `packed-refs` as well. */
const moveLongBranch = `printf '%s\\n' "$(git rev-parse HEAD) refs/heads/${LONG_NAME}" "$(git rev-parse HEAD~1) refs/remotes/origin/${LONG_NAME}" > .git/packed-refs`;

const LONG_PUSHES: ReadonlyArray<LongPushRow> = [
  {
    label: 'every matching branch, a name too long for a path up to date',
    changed: COMMIT_ON_MAIN,
    refspecs: [':'],
    gitExit: 0,
  },
  {
    label: 'every matching branch, a name too long for a path moved',
    changed: `${COMMIT_ON_MAIN} && ${moveLongBranch}`,
    refspecs: [':'],
    gitExit: 0,
  },
  {
    label: 'every matching branch, a symbolic one left dangling',
    changed: `${COMMIT_ON_MAIN} && git symbolic-ref refs/heads/sym refs/heads/gone`,
    refspecs: [':'],
    gitExit: 0,
  },
  {
    label: 'a branch whose tracking ref is locked',
    changed: `${COMMIT_ON_MAIN} && mkdir -p .git/refs/remotes/origin && touch .git/refs/remotes/origin/main.lock`,
    refspecs: ['main'],
    gitExit: 0,
  },
  {
    label: 'every matching branch under a lease, a name too long for a path moved',
    changed: `${COMMIT_ON_MAIN} && git update-ref refs/remotes/origin/main HEAD~1 && ${moveLongBranch}`,
    refspecs: [':'],
    isLeased: true,
    gitExit: 1,
  },
];

/** git and tsgit each push a repository that packs a name too long for a path. */
const runLongPush = async (row: LongPushRow) => {
  const theirs = initRepo('files');
  write(theirs, 'c', 'x\n');
  commitAll(theirs, 'base');
  git(theirs, 'branch', 'sym');
  git(theirs, 'remote', 'add', 'origin', PUSH_URL);
  shell(
    theirs,
    `echo "$(git rev-parse HEAD) refs/heads/${LONG_NAME}" > .git/packed-refs && git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'`,
  );
  const ours = `${theirs}-ts`;
  const theirPeer = seedPeer(theirs, `${theirs}-peers`);
  cpSync(`${theirs}-peers`, `${ours}-peers`, { recursive: true });
  shell(theirs, row.changed);
  copyRepository(theirs, ours);
  const gitExit = exitOf(
    theirs,
    `git -c "url.${theirPeer}.insteadOf=${PUSH_URL}" push -q ${row.isLeased ? '--force-with-lease' : ''} origin ${row.refspecs.join(' ')}`,
  );
  const outcome = await withRepository(ours, (repo) =>
    push(
      { ...repo.ctx, transport: backendTransport(`${ours}-peers`) },
      {
        remote: 'origin',
        refspecs: row.refspecs,
        ...(row.isLeased ? { forceWithLease: 'auto' as const } : {}),
      },
    ),
  ).then(
    () => 'done',
    (err: unknown) => (err as TsgitError).data,
  );
  const stateOf = (dir: string, peer: string) => ({ ...refsOf(dir), peer: refsOf(peer).refs });
  return {
    gitExit,
    outcome,
    theirs: stateOf(theirs, theirPeer),
    ours: stateOf(ours, path.join(`${ours}-peers`, 'peer.git')),
  };
};

const UNREADABLE_TARGETS: ReadonlyArray<{ readonly label: string; readonly target: string }> = [
  { label: 'a packed name too long for a path', target: `refs/remotes/origin/${LONG_NAME}` },
  { label: 'a missing name too long for a path', target: `refs/remotes/origin/${LONG_NAME}y` },
  { label: 'a missing name', target: 'refs/remotes/origin/gone' },
  { label: 'a name under a loose ref', target: 'refs/heads/main/x' },
  { label: 'itself', target: 'refs/remotes/origin/HEAD' },
  { label: 'a name git refuses', target: 'refs/heads/a..b' },
];

/** `aside`, reachable from a packed tracking ref too long for a path, beside a remote HEAD. */
const seedRemoteHead = (target: string): string => {
  const dir = realpathSync(initRepo('files'));
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  shell(
    dir,
    `echo "$(git commit-tree -p main -m aside 'main^{tree}') refs/remotes/origin/${LONG_NAME}" > .git/packed-refs`,
  );
  shell(dir, `mkdir -p .git/refs/remotes/origin`);
  write(path.join(dir, '.git'), 'refs/remotes/origin/HEAD', `ref: ${target}\n`);
  return dir;
};

const RAW_PRUNE: TrackingRow = {
  label: 'a pruning fetch',
  cloned: peerBranch(raw('caf\\350')),
  changed: `${peerDeletion(raw('caf\\350'))} && ${MOVE_MAIN}`,
  prune: true,
};

/** A clone git made of a peer, its tsgit twin, and the peer changed since. */
const seedClonedTwins = (row: TrackingRow, backend: Backend) => {
  const work = initRepo('reftable');
  write(work, 'c', 'x\n');
  commitAll(work, 'base');
  const peers = `${work}-peers`;
  const peer = seedPeer(work, peers);
  shell(peer, row.cloned);
  const theirs = `${work}-clone`;
  runGit(['clone', '-q', `--ref-format=${backend}`, peer, theirs], { env: DATED_ENV });
  git(theirs, 'config', 'user.name', 'A');
  git(theirs, 'config', 'user.email', 'a@x');
  git(theirs, 'remote', 'set-url', 'origin', PUSH_URL);
  if (row.inClone !== undefined) shell(theirs, row.inClone);
  const ours = `${theirs}-ts`;
  copyRepository(theirs, ours);
  shell(peer, row.changed);
  return { peers, peer, theirs, ours };
};

const trackingStateOf = (dir: string, fetchHead: string): Readonly<Record<string, unknown>> => ({
  ...refsOf(dir),
  logs: logsOf(dir),
  fetchHead,
  locks: lockFilesOf(dir),
});

/** git and tsgit each fetch the changed peer into their clone. */
const runTrackingFetch = async (row: TrackingRow, backend: Backend) => {
  const { peers, peer, theirs, ours } = seedClonedTwins(row, backend);
  // As configuration: git's `--prune` flag would be spelled in the reflog action.
  const gitExit = exitOf(
    theirs,
    `git -c fetch.prune=${row.prune} -c "url.${peer}.insteadOf=${PUSH_URL}" fetch origin`,
  );
  const outcome = await withRepository(ours, (repo) =>
    fetch(
      { ...repo.ctx, transport: backendTransport(peers) },
      { remote: 'origin', prune: row.prune },
    ),
  ).then(
    () => 'done',
    (err: unknown) => (err as TsgitError).data,
  );
  // git records the url `insteadOf` gave it.
  const theirFetchHead = gitFileOf(theirs, 'FETCH_HEAD').replaceAll(
    peer.slice(0, -'.git'.length),
    PUSH_URL.slice(0, -'.git'.length),
  );
  return {
    gitExit,
    outcome,
    theirs: trackingStateOf(theirs, theirFetchHead),
    ours: trackingStateOf(ours, gitFileOf(ours, 'FETCH_HEAD')),
  };
};

/** git and tsgit each clone, into a files repository, a peer of raw names. */
const runClone = async (gitFormat: Backend, peerScript: string) => {
  const work = seedPushWork();
  shell(work, `git tag -a -m t ${raw('a\\351')}`);
  const peers = `${work}-peers`;
  const peer = seedPeer(work, peers);
  shell(peer, peerScript);
  const theirs = `${work}-clone`;
  const ours = `${work}-clone-ts`;
  const gitExit = exitOf(work, `git clone -q --ref-format=${gitFormat} "${peer}" "${theirs}"`);
  const ctx = { ...createNodeContext({ workDir: ours }), transport: backendTransport(peers) };
  const outcome = await clone(ctx, { url: PUSH_URL }).then(
    () => 'done',
    (err: unknown) => (err as TsgitError).data,
  );
  // No repository owns this context, so nothing else closes the packs it opened.
  await disposePackRegistry(ctx);
  return { peers, peer, theirs, ours, gitExit, outcome };
};

/** git's clone also writes `refs/remotes/origin/HEAD`, whatever the names are. */
const clonedRefsOf = (dir: string): Readonly<Record<string, string>> => {
  const { refs = '', head = '' } = refsOf(dir);
  const lines = refs.split('\n').filter((line) => !line.startsWith('refs/remotes/origin/HEAD '));
  return { refs: lines.join('\n'), head };
};

/** What git and tsgit each read of the refs of one repository: one character per byte. */
const readAsBothTools = async (dir: string) => {
  const read = (...args: ReadonlyArray<string>): string =>
    latin1(runGitBytes(['-C', dir, ...args]));
  const side = read('rev-parse', ':/aside').trim();
  const bundle = path.join(dir, 'all.bundle');
  const theirs = {
    fsckExit: tryRunGitWithExit(['-C', dir, 'fsck']).exitCode,
    refs: read('for-each-ref', '--format=%(objectname) %(refname)'),
    all: read('rev-list', '--all').trim().split('\n').sort(),
    name: read('name-rev', '--name-only', side).trim(),
    described: read('describe', '--all', side).trim(),
    bundled: (read('bundle', 'create', '-q', bundle, '--all'), headsReadByGit(dir, bundle)),
  };
  const spelt = (text: string): string => latin1(encodeEscaped(text));
  const ours = await withRepository(dir, async (repo) => ({
    fsckExit: (await repo.fsck()).exitCode,
    refs: spelt(
      (await getRefStore(repo.ctx).listRefs('refs/' as RefName))
        .map(({ name, value }) => `${value.kind === 'direct' ? value.id : ''} ${name}\n`)
        .join(''),
    ),
    all: (await repo.revList({ all: true })).entries.map(({ id }) => id as string).sort(),
    name: spelt((await repo.nameRev(side))?.ref?.slice('refs/'.length) ?? ''),
    described: spelt((await repo.describe(side, { all: true })).name),
    bundled: spelt(
      (await repo.bundle.create({ all: true })).refs
        .map(({ oid, name }) => `${oid} ${name}\n`)
        .join(''),
    ),
  }));
  return { theirs, ours };
};

const headsListedBy = async (dir: string, bundle: string): Promise<string> => {
  const { refs } = await withRepository(dir, (repo) => repo.bundle.listHeads({ path: bundle }));
  return latin1(encodeEscaped(refs.map(({ oid, name }) => `${oid} ${name}\n`).join('')));
};

const headsReadByGit = (dir: string, bundle: string): string =>
  latin1(runGitBytes(['-C', dir, 'bundle', 'list-heads', bundle]));

/** Under its real path: tsgit reads a bundle only from inside the repository it opened. */
const seedRawBundleSource = (): string => {
  const dir = realpathSync(initRepo('reftable'));
  seedRawBranches(dir);
  shell(dir, `git tag ${raw('v\\351')}`);
  return dir;
};

const configFileOf = (dir: string): string => path.join(dir, '.git', 'config');

const configBytesOf = (dir: string): string => latin1(readFileSync(configFileOf(dir)));

/** A raw byte in a value, in a subsection name and in a comment. */
const RAW_CONFIG =
  '[user]\n\tsigningkey = J\xe9\n[branch "caf\xe9"]\n\t# caf\xe9\n\tremote = origin\n';

const BYTE_ORDER_MARK = '\xef\xbb\xbf';

interface ConfigWrite {
  readonly label: string;
  readonly script: string;
  readonly ours: (repo: Repository) => Promise<unknown>;
}

const CONFIG_WRITES: ReadonlyArray<ConfigWrite> = [
  {
    label: 'adds a key',
    script: 'git config core.x 1',
    ours: (repo) => repo.config.set({ key: 'core.x', value: '1' }),
  },
  {
    label: 'replaces a value',
    script: 'git config user.signingkey k',
    ours: (repo) => repo.config.set({ key: 'user.signingkey', value: 'k' }),
  },
  {
    label: 'unsets a key',
    script: 'git config --unset user.signingkey',
    ours: (repo) => repo.config.unset({ key: 'user.signingkey' }),
  },
  {
    label: 'renames the raw section',
    script: `git config --rename-section "branch.$(printf 'caf\\351')" branch.other`,
    ours: (repo) =>
      repo.config.renameSection({ oldName: `branch.${RAW}`, newName: 'branch.other' }),
  },
  {
    label: 'removes the raw section',
    script: `git config --remove-section "branch.$(printf 'caf\\351')"`,
    ours: (repo) => repo.config.removeSection({ name: `branch.${RAW}` }),
  },
];

const CONFIG_LAYOUTS: ReadonlyArray<{
  readonly layout: string;
  readonly of: (config: string) => string;
}> = [
  { layout: 'LF line ends', of: (config) => config },
  { layout: 'CRLF line ends', of: (config) => config.replaceAll('\n', '\r\n') },
  { layout: 'a byte order mark', of: (config) => `${BYTE_ORDER_MARK}# first\n${config}` },
  {
    layout: 'a byte order mark right before the first header',
    of: (config) => `${BYTE_ORDER_MARK}${config}`,
  },
];

/** git's own config, the raw lines after it, laid out as `of` says. */
const seedRawConfig =
  (of: (config: string) => string): Row['seed'] =>
  (dir) => {
    const config = `${configBytesOf(dir)}${RAW_CONFIG}`;
    writeFileSync(configFileOf(dir), Buffer.from(of(config), 'latin1'));
  };

/** `name = J\xE9` in the config, and no identity in the environment to win over it. */
const seedRawUserName: Row['seed'] = (dir) => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  appendFileSync(path.join(dir, '.git/config'), Buffer.from('[user]\n\tname = J\xe9\n', 'latin1'));
};

const { GIT_AUTHOR_NAME, GIT_COMMITTER_NAME, ...UNNAMED_ENV } = DATED_ENV;

const RAW_NAME_COMMIT: Row = {
  label: 'a commit under a raw user name',
  seed: seedRawUserName,
  theirs: (dir) => {
    runGit(['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'c'], { env: UNNAMED_ENV });
  },
  ours: (repo) => repo.commit({ message: 'c', allowEmpty: true }),
};

const commitBytesOf = (dir: string): string =>
  latin1(runGitBytes(['-C', dir, 'cat-file', 'commit', 'HEAD']));

/** HEAD on `caf\xE9`, its upstream configured by git, and a peer for git and one for tsgit. */
const seedUpstreamTwins = (backend: Backend) => {
  const theirs = seedPushWork(backend);
  shell(
    theirs,
    `b=${raw('caf\\351')} && git checkout -q "$b" && git config "branch.$b.remote" origin && git config "branch.$b.merge" "refs/heads/$b"`,
  );
  const ours = `${theirs}-ts`;
  copyRepository(theirs, ours);
  const theirPeer = seedPeer(theirs, `${theirs}-peers`);
  const ourPeers = `${ours}-peers`;
  return { theirs, ours, theirPeer, ourPeers, ourPeer: seedPeer(ours, ourPeers) };
};

const runPlainPush = async (backend: Backend) => {
  const twins = seedUpstreamTwins(backend);
  const { theirs, ours, theirPeer, ourPeers } = twins;
  for (const work of [theirs, ours]) shell(work, 'git commit -q --allow-empty -m next');
  shell(theirs, `git -c "url.${theirPeer}.insteadOf=${PUSH_URL}" push -q`);
  await withRepository(ours, (repo) =>
    push({ ...repo.ctx, transport: backendTransport(ourPeers) }, {}),
  );
  return twins;
};

const ADVANCE_RAW_BRANCH = `b=${raw('caf\\351')} && git update-ref "refs/heads/$b" "$(git commit-tree -p "$b" -m next "$b^{tree}")"`;

const runPlainPull = async (backend: Backend) => {
  const twins = seedUpstreamTwins(backend);
  const { theirs, ours, theirPeer, ourPeer, ourPeers } = twins;
  for (const peer of [theirPeer, ourPeer]) shell(peer, ADVANCE_RAW_BRANCH);
  shell(theirs, `git -c "url.${theirPeer}.insteadOf=${PUSH_URL}" pull -q --ff-only`);
  await withRepository(ours, (repo) =>
    pull({ ...repo.ctx, transport: backendTransport(ourPeers) }, {}),
  );
  return twins;
};

/** A config that starts with a byte order mark directly before `[core]`, and holds a raw byte. */
const seedMarkedConfig = (): string => {
  const dir = initRepo('files');
  const marked = '\xef\xbb\xbf[core]\n\texcludesfile = caf\xe9\n';
  writeFileSync(path.join(dir, '.git/config'), Buffer.from(marked, 'latin1'));
  return dir;
};

/** A worktree id as a word of a double-quoted shell string, and as tsgit spells it. */
const WORKTREE_IDS = [
  { label: 'worktree with a plain id', word: 'w', id: 'w' },
  { label: 'worktree with a raw id', word: "$(printf 'w\\351')", id: 'w\uDCE9' },
];

const WORKTREE_WRITES = WORKTREE_IDS.flatMap((worktree) => [
  { ...worktree, written: 'a new ref', ref: 'refs/bisect/bad' },
  { ...worktree, written: 'the HEAD', ref: 'HEAD' },
]);

const REFUSED_WORKTREE_WRITES = WORKTREE_IDS.flatMap(({ label, word, id }) => [
  {
    label,
    word,
    refused: 'a ref from a wrong old value',
    target: { word, id },
    expected: 'HEAD',
    code: 'REF_UPDATE_CONFLICT',
  },
  {
    label: `absent ${label}`,
    word,
    refused: 'a ref',
    target: { word: `x${word}`, id: `x${id}` },
    expected: '',
    code: 'FILE_NOT_FOUND',
  },
]);

/** What `script` prints in `dir`, one character per byte. */
const printedBy = (dir: string, script: string): string =>
  latin1(execFileSync('sh', ['-c', script], { cwd: dir, env: DATED_ENV }));

/** main at two commits, and two detached worktrees whose refs/bisect/good is the first. */
const seedLinkedWorktrees = (word: string): string => {
  const dir = initRepo('reftable');
  write(dir, 'c', 'one\n');
  commitAll(dir, 'one');
  write(dir, 'c', 'two\n');
  commitAll(dir, 'two');
  for (const name of [word, '\uFFFD']) {
    shell(
      dir,
      `l="${dir}-linked/${name}"; git worktree add -q --detach "$l" && git -C "$l" update-ref refs/bisect/good HEAD~1`,
    );
  }
  return dir;
};

/** Every record under a prefixed name. git keeps the prefix when it writes and drops it when it reads, so no command shows one. */
const PREFIXED_NAMES =
  "cat .git/worktrees/*/reftable/*.ref | LC_ALL=C grep -a -o -E 'worktrees/[^/]+/(refs/bisect/bad|HEAD)'";

/** The refs, HEAD and its log in each worktree, and the directories that hold their stacks. */
const worktreesOf = (dir: string, word: string): ReadonlyArray<string> => [
  printedBy(dir, `ls .git/worktrees; ${PREFIXED_NAMES} || true`),
  ...[dir, `${dir}-linked/${word}`, `${dir}-linked/\uFFFD`].map((worktree) =>
    printedBy(
      dir,
      `cd "${worktree}" && git for-each-ref --format='%(refname) %(objectname)' && git rev-parse HEAD && git log -g --date=raw --format='%gD %H %gn %ge %gs' HEAD`,
    ),
  ),
];

describe.skipIf(!GIT_AVAILABLE)('integration — ref names against git', () => {
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('Given a reftable stack whose newer table deletes a branch named above U+FFFF', () => {
    describe('When tsgit lists the branches', () => {
      it(
        'Then it lists the branches git lists',
        async () => {
          // Arrange
          const dir = initRepo('reftable');
          seedDeletionInNewerTable(dir);
          expect(tablesOf(dir)).toHaveLength(2);
          const sut = branchNamesListedBy;

          // Act
          const result = await sut(dir);

          // Assert
          expect(result).toBe(branchNamesOf(dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(BACKENDS)(
    'Given a %s repository with two branches git and `<` order apart',
    (backend) => {
      describe('When tsgit packs the refs', () => {
        it(
          'Then git finds each branch at its commit',
          async () => {
            // Arrange
            const dir = initRepo(backend);
            seedWideBranches(dir);
            const base = idOf(dir, 'main');
            const sut = withRepository;

            // Act
            await sut(dir, (repo) => repo.packRefs());

            // Assert
            expect(idOf(dir, `refs/heads/${WIDE_A}`)).toBe(base);
            expect(idOf(dir, `refs/heads/${EMOJI}`)).toBe(base);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(!POSIX)('Given a reftable repository git left raw branch names in', () => {
    describe.each(OTHER_WRITES)('When git and tsgit each run $label', (row) => {
      it(
        'Then tsgit leaves the refs git leaves',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut(row);

          // Assert
          expect(refsOf(ours)).toEqual(refsOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe.each(RAW_BRANCH_WRITES)('When git and tsgit each run $label', (row) => {
      it(
        'Then tsgit leaves the refs git leaves',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut(row);

          // Assert
          expect(refsOf(ours)).toEqual(refsOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given git left a raw branch name as the previous checkout', () => {
    describe('When git and tsgit each check out `-`', () => {
      it(
        'Then tsgit leaves the HEAD, refs and logs git leaves',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut({
            label: 'a checkout of the previous branch',
            seed: seededWith(`git checkout -q ${raw('caf\\351')} && git checkout -q main`),
            theirs: (dir) => git(dir, 'checkout', '-q', '-'),
            ours: (repo) => repo.checkout({ rev: '-' }),
          });

          // Assert
          expect(refsOf(ours)).toEqual(refsOf(theirs));
          expect(logsOf(ours)).toEqual(logsOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a files repository with raw branch names in packed-refs', () => {
    describe.each(PACKED_WRITES)('When git and tsgit each run $label', (row) => {
      it(
        'Then tsgit leaves the refs, packed-refs and HEAD git leaves',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut(row, 'files');

          // Assert
          expect(filesStateOf(ours)).toEqual(filesStateOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  // Linux git creates the lock file of a raw name, so only macOS refuses these.
  describe.skipIf(process.platform !== 'darwin')(
    'Given a files repository on a file system that cannot name a raw ref',
    () => {
      describe.each(REFUSED_WRITES)('When git and tsgit each run $label', (row) => {
        it(
          'Then both refuse and leave the same state',
          async () => {
            // Arrange
            const { theirs, ours } = twinsOf(row.seed, 'files');
            const sut = refusalOf;

            // Act
            const status = exitOf(theirs, row.theirs);
            const result = await sut(ours, (repo) => row.ours(repo, ours));

            // Assert
            expect(status).not.toBe(0);
            expect(result).toEqual(REFUSAL);
            expect(refusedStateOf(ours)).toEqual(refusedStateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(process.platform !== 'darwin')(
    'Given a rename the files backend cannot store whole',
    () => {
      describe.each(REFUSED_RENAMES)('When git and tsgit each run $label', (row) => {
        it(
          'Then both refuse and leave the same refs, logs, config and locks',
          async () => {
            // Arrange
            const { theirs, ours } = twinsOf(row.seed, 'files');
            const sut = refusalOf;

            // Act
            const status = exitOf(theirs, row.theirs);
            const result = await sut(ours, (repo) => row.ours(repo, ours));

            // Assert
            expect(status).not.toBe(0);
            expect(result).toEqual(REFUSAL);
            expect(renameStateOf(ours)).toEqual(renameStateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(!POSIX)('Given a reftable repository with a raw tracking ref', () => {
    describe('When git and tsgit each rename the remote', () => {
      it(
        'Then tsgit leaves the refs, logs and config git leaves',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut(RAW_REMOTE_RENAME);

          // Assert
          expect(refsOf(ours)).toEqual(refsOf(theirs));
          expect(logsOf(ours)).toEqual(logsOf(theirs));
          expect(gitFileOf(ours, 'config')).toEqual(gitFileOf(theirs, 'config'));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a peer holding raw branch and tag names', () => {
    describe.each(RAW_PUSHES)('When git and tsgit each run $label', (row) => {
      it(
        'Then the peer of tsgit holds the refs the peer of git holds',
        async () => {
          // Arrange
          const sut = runPush;

          // Act
          const { ourPeer, theirPeer } = await sut(row);

          // Assert
          expect(refsOf(ourPeer)).toEqual(refsOf(theirPeer));
        },
        ROW_TIMEOUT,
      );

      it(
        'Then the pre-push hook is fed the bytes git feeds it',
        async () => {
          // Arrange
          const sut = runPush;

          // Act
          const { ours, theirs } = await sut(row);

          // Assert
          expect(fedToHook(ours)).toBe(fedToHook(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  // Linux only: APFS refuses the file name.
  describe.skipIf(process.platform !== 'linux')(
    'Given a loose file whose name is not UTF-8, HEAD on it',
    () => {
      describe('When tsgit lists the branches', () => {
        it(
          'Then it lists the branches git lists',
          async () => {
            // Arrange
            const dir = initRepo('files');
            seedRawHead(dir);
            const sut = branchNamesListedBy;

            // Act
            const result = await sut(dir);

            // Assert
            expect(result).toBe(branchNamesOf(dir));
            expect(result).toBe('refs/heads/caf\xe9\nrefs/heads/main\n');
          },
          ROW_TIMEOUT,
        );
      });

      describe('When git and tsgit each commit', () => {
        it(
          'Then tsgit moves the raw branch to the commit git writes',
          async () => {
            // Arrange
            const sut = runRow;

            // Act
            const { ours, theirs } = await sut(
              {
                label: 'a commit',
                seed: seedRawHead,
                theirs: (dir) => git(dir, 'commit', '-q', '--allow-empty', '-m', 'c'),
                ours: (repo) => repo.commit({ message: 'c', allowEmpty: true }),
              },
              'files',
            );

            // Assert
            expect(refsOf(ours)).toEqual(refsOf(theirs));
            expect(logsOf(ours)).toEqual(logsOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(!POSIX)('Given a peer of raw names and an empty repository', () => {
    const fetches = RAW_NAME_BACKENDS.flatMap((backend) =>
      PROTOCOLS.map((protocol) => ({ ...protocol, backend })),
    );
    describe.each(fetches)(
      'When git and tsgit each fetch it over protocol v$protocol into $backend',
      (row) => {
        it(
          'Then tsgit leaves the refs and FETCH_HEAD git leaves, and again on a second fetch',
          async () => {
            // Arrange
            const sut = runFetch;

            // Act
            const { first, second } = await sut(row, row.backend);

            // Assert
            expect(first.ours).toEqual(first.theirs);
            expect(second.ours).toEqual(second.theirs);
          },
          ROW_TIMEOUT,
        );
      },
    );
  });

  describe.skipIf(process.platform !== 'darwin')(
    'Given a files clone on a file system that cannot name a raw ref',
    () => {
      describe.each(FILES_FETCHES)('When git and tsgit each run $label', (row) => {
        it(
          'Then tsgit ends as git does and leaves the refs, logs and FETCH_HEAD git leaves',
          async () => {
            // Arrange
            const sut = runTrackingFetch;

            // Act
            const result = await sut(row, 'files');

            // Assert
            expect(result.gitExit).toBe(row.gitExit);
            expect(result.outcome).toEqual(row.outcome);
            expect(result.ours).toEqual(result.theirs);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(process.platform !== 'linux')(
    'Given a files clone on a file system that names a raw ref',
    () => {
      describe.each(NAMED_FETCHES)('When git and tsgit each run $label', (row) => {
        it(
          'Then tsgit ends as git does and leaves the refs, logs and FETCH_HEAD git leaves',
          async () => {
            // Arrange
            const sut = runTrackingFetch;

            // Act
            const result = await sut(row, 'files');

            // Assert
            expect(result.gitExit).toBe(row.gitExit);
            expect(result.outcome).toEqual(row.outcome);
            expect(result.ours).toEqual(result.theirs);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(!POSIX)('Given a files clone whose tracking refs are packed', () => {
    describe.each(LONG_PRUNES)('When git and tsgit each run $label', (row) => {
      it(
        'Then tsgit ends as git does and leaves the refs, logs and FETCH_HEAD git leaves',
        async () => {
          // Arrange
          const sut = runTrackingFetch;

          // Act
          const result = await sut(row, 'files');

          // Assert
          expect(result.gitExit).toBe(row.gitExit);
          expect(result.outcome).toEqual(row.outcome);
          expect(result.ours).toEqual(result.theirs);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a remote with a packed tracking ref too long for a path', () => {
    describe('When git and tsgit each remove the remote', () => {
      it(
        'Then both refuse, and every tracking ref and the remote stay',
        async () => {
          // Arrange
          const { theirs, ours } = twinsOf(seedLongTracking, 'files');
          const sut = refusalOf;

          // Act
          const status = exitOf(theirs, 'git remote remove origin');
          const result = await sut(ours, (repo) => repo.remote.remove({ name: 'origin' }));

          // Assert
          expect(status).toBe(1);
          expect(result).toEqual(LONG_REFUSAL);
          expect(filesStateOf(ours)).toEqual(filesStateOf(theirs));
          expect(lockFilesOf(ours)).toEqual([]);
          expect(git(ours, 'config', '--get-regexp', '^remote')).toBe(
            git(theirs, 'config', '--get-regexp', '^remote'),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a branch too long for a path that the peer holds', () => {
    describe.each(LONG_PUSHES)('When git and tsgit each push $label', (row) => {
      it(
        'Then tsgit completes and leaves the refs git leaves on both sides',
        async () => {
          // Arrange
          const sut = runLongPush;

          // Act
          const result = await sut(row);

          // Assert
          expect([result.gitExit, result.outcome]).toEqual([row.gitExit, 'done']);
          expect(result.ours).toEqual(result.theirs);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a remote HEAD whose target cannot be read', () => {
    describe.each(UNREADABLE_TARGETS)('When it points at $label', ({ target }) => {
      it(
        'Then tsgit checks, walks, names and bundles the repository as git does',
        async () => {
          // Arrange
          const sut = readAsBothTools;
          const dir = seedRemoteHead(target);

          // Act
          const { theirs, ours } = await sut(dir);

          // Assert
          const { refs: _listed, ...expected } = theirs;
          expect(expected.fsckExit).toBeGreaterThan(0);
          expect(ours).toMatchObject(expected);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When it is a link to a file that holds a name git refuses', () => {
      it(
        'Then tsgit walks, names and bundles the repository as git does',
        async () => {
          // Arrange
          const sut = readAsBothTools;
          const dir = seedRemoteHead('refs/heads/a..b');
          const outside = path.join(dir, '.git/outside');
          renameSync(path.join(dir, '.git/refs/remotes/origin/HEAD'), outside);
          symlinkSync(outside, path.join(dir, '.git/refs/remotes/origin/HEAD'));

          // Act
          const { theirs, ours } = await sut(dir);

          // Assert
          const { refs: _listed, ...expected } = theirs;
          expect(expected.name).toBe(`remotes/origin/${LONG_NAME}`);
          expect(ours).toMatchObject(expected);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a reftable clone whose raw tracking ref is gone', () => {
    describe('When git and tsgit each fetch with prune', () => {
      it(
        'Then tsgit prunes it as git does',
        async () => {
          // Arrange
          const sut = runTrackingFetch;

          // Act
          const result = await sut(RAW_PRUNE, 'reftable');

          // Assert
          expect(result.gitExit).toBe(0);
          expect(result.outcome).toBe('done');
          expect(result.ours).toEqual(result.theirs);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a peer of raw names and an empty directory', () => {
    describe.each(BACKENDS)('When git clones it into $0 and tsgit into files', (gitFormat) => {
      it(
        'Then tsgit holds the refs git holds, and a fetch with nothing new succeeds',
        async () => {
          // Arrange
          const sut = runClone;

          // Act
          const { peers, theirs, ours, gitExit, outcome } = await sut(gitFormat, 'true');

          // Assert
          expect(gitExit).toBe(0);
          expect(outcome).toBe('done');
          expect(clonedRefsOf(ours)).toEqual(clonedRefsOf(theirs));
          await withRepository(ours, (repo) =>
            fetch({ ...repo.ctx, transport: backendTransport(peers) }, { remote: 'origin' }),
          );
          expect(clonedRefsOf(ours)).toEqual(clonedRefsOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)(
    'Given a peer with a raw name below a component too long for a path',
    () => {
      describe('When git and tsgit each clone it into files', () => {
        it(
          'Then tsgit lists, walks, names, bundles and checks the clone as git does',
          async () => {
            // Arrange
            const sut = readAsBothTools;
            const side = '$(git commit-tree -p main -m aside main^{tree})';
            const { ours, gitExit, outcome } = await runClone(
              'files',
              `git update-ref refs/heads/${LONG_RAW} ${side}`,
            );

            // Act
            const { theirs: expected, ours: result } = await sut(ours);

            // Assert
            expect([gitExit, outcome]).toEqual([0, 'done']);
            expect(expected.refs).toContain('x'.repeat(300));
            expect(result).toEqual(expected);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(process.platform !== 'darwin')(
    'Given a peer whose HEAD is a raw name, on a file system that cannot name it',
    () => {
      describe('When git and tsgit each clone it', () => {
        it(
          'Then both refuse and leave no repository',
          async () => {
            // Arrange
            const sut = runClone;

            // Act
            const { theirs, ours, gitExit, outcome } = await sut(
              'files',
              `git symbolic-ref HEAD refs/heads/${raw('caf\\351')}`,
            );

            // Assert
            expect(gitExit).toBe(128);
            expect(outcome).toEqual(REFUSAL);
            expect(existsSync(theirs)).toBe(false);
            expect(existsSync(path.join(ours, '.git'))).toBe(false);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(process.platform !== 'linux')(
    'Given a peer whose HEAD is a raw name, on a file system that names it',
    () => {
      describe('When git and tsgit each clone it', () => {
        it(
          'Then tsgit leaves the refs and branch configuration git leaves, its raw branch loose',
          async () => {
            // Arrange
            const sut = runClone;

            // Act
            const { theirs, ours, gitExit, outcome } = await sut(
              'files',
              `git symbolic-ref HEAD refs/heads/${raw('caf\\351')}`,
            );

            // Assert
            expect([gitExit, outcome]).toEqual([0, 'done']);
            expect(clonedRefsOf(ours)).toEqual(clonedRefsOf(theirs));
            const branchConfigOf = (dir: string): string =>
              latin1(runGitBytes(['-C', dir, 'config', '--get-regexp', '^branch[.]']));
            expect(branchConfigOf(ours)).toBe(branchConfigOf(theirs));
            const packed = gitFileOf(ours, 'packed-refs');
            expect(packed).toContain(' refs/remotes/origin/caf\xe9\n');
            expect(packed).not.toContain(' refs/heads/caf\xe9\n');
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(!POSIX)(
    'Given a repository with a linked worktree whose directory is named U+FFFD',
    () => {
      const seedReplacedWorktree = (backend: (typeof BACKENDS)[number]): string => {
        const dir = initRepo(backend);
        write(dir, 'c', 'x\n');
        commitAll(dir, 'base');
        const linked = `${dir}-linked/\uFFFD`;
        git(dir, 'worktree', 'add', '-q', '--detach', linked);
        git(linked, 'update-ref', 'refs/bisect/good', 'HEAD');
        return dir;
      };
      const BY_BYTE = 'worktrees/\uDCFF/refs/bisect';

      describe.each(BACKENDS)('When tsgit reads a ref of the worktree FF on %s', (backend) => {
        it(
          'Then the ref is missing, though the ref of the worktree there reads',
          async () => {
            // Arrange
            const dir = seedReplacedWorktree(backend);
            const names = ['worktrees/\uFFFD/refs/bisect/good', `${BY_BYTE}/good`];

            // Act
            const result = await withRepository(dir, (repo) => {
              const sut = getRefStore(repo.ctx);
              return Promise.all(names.map((name) => sut.resolveDirect(name as RefName)));
            });

            // Assert
            expect(result).toEqual([
              { kind: 'direct', id: idOf(dir, 'HEAD') },
              { kind: 'missing' },
            ]);
          },
          ROW_TIMEOUT,
        );
      });

      const unnameable = process.platform === 'darwin' ? BACKENDS : [];
      describe.each(unnameable)('When tsgit writes a ref of the worktree FF on %s', (backend) => {
        it(
          'Then it refuses, as git does, and the worktree there keeps its refs',
          async () => {
            // Arrange
            const dir = seedReplacedWorktree(backend);
            const name = `${BY_BYTE}/bad` as RefName;
            const id = idOf(dir, 'HEAD') as ObjectId;
            const linked = `${dir}-linked/\uFFFD`;
            const before = refsOf(linked);
            const script = `git update-ref worktrees/${raw('\\377')}/refs/bisect/bad HEAD`;

            // Act
            const result = await refusalOf(dir, (repo) =>
              getRefStore(repo.ctx).applyRefUpdates([{ kind: 'set', name, id }]),
            );

            // Assert
            expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
            expect(refsOf(linked)).toEqual(before);
            expect(exitOf(dir, script)).toBe(128);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.skipIf(process.platform !== 'linux')(
    'Given a reftable repository with a linked worktree, and one named U+FFFD beside it',
    () => {
      describe.each(WORKTREE_IDS)('When tsgit reads refs of the $label', ({ word, id }) => {
        it(
          'Then each ref of the worktree there reads as git reads it, and one of no worktree is missing',
          async () => {
            // Arrange
            const dir = seedLinkedWorktrees(word);
            const names = [`worktrees/${id}/refs/bisect/good`, `worktrees/x${id}/refs/bisect/good`];

            // Act
            const result = await withRepository(dir, (repo) => {
              const sut = getRefStore(repo.ctx);
              return Promise.all(names.map((name) => sut.resolveDirect(name as RefName)));
            });

            // Assert
            const verify = (name: string): string => `git rev-parse -q --verify "${name}"`;
            const good = printedBy(dir, verify(`worktrees/${word}/refs/bisect/good`)).trim();
            expect(result).toEqual([{ kind: 'direct', id: good }, { kind: 'missing' }]);
            expect(good).toBe(idOf(dir, 'HEAD~1'));
            expect(exitOf(dir, verify(`worktrees/x${word}/refs/bisect/good`))).toBe(1);
          },
          ROW_TIMEOUT,
        );
      });

      describe.each(WORKTREE_WRITES)(
        'When git and tsgit each write $written of the $label',
        ({ word, id, ref }) => {
          it(
            'Then tsgit leaves the refs and logs git leaves in every worktree',
            async () => {
              // Arrange
              const theirs = seedLinkedWorktrees(word);
              const ours = seedLinkedWorktrees(word);
              const before = worktreesOf(ours, word);
              shell(theirs, `git update-ref -m move "worktrees/${word}/${ref}" HEAD~1`);
              const sut = updateRef;

              // Act
              await withRepository(ours, (repo) =>
                sut(
                  repo.ctx,
                  `worktrees/${id}/${ref}` as RefName,
                  idOf(ours, 'HEAD~1') as ObjectId,
                  {
                    reflogMessage: 'move',
                  },
                ),
              );

              // Assert
              expect(worktreesOf(ours, word)).toEqual(worktreesOf(theirs, word));
              expect(worktreesOf(ours, word)).not.toEqual(before);
            },
            ROW_TIMEOUT,
          );
        },
      );

      describe.each(REFUSED_WORKTREE_WRITES)(
        'When git and tsgit each write $refused of the $label',
        ({ word, target, expected, code }) => {
          it(
            `Then both refuse, tsgit with ${code}, and every worktree keeps its refs`,
            async () => {
              // Arrange
              const theirs = seedLinkedWorktrees(word);
              const ours = seedLinkedWorktrees(word);
              const before = worktreesOf(ours, word);
              const id = idOf(ours, 'HEAD') as ObjectId;
              const sut = updateRef;
              const script = `git update-ref "worktrees/${target.word}/refs/bisect/good" HEAD ${expected}`;

              // Act
              const result = await refusalOf(ours, (repo) =>
                sut(repo.ctx, `worktrees/${target.id}/refs/bisect/good` as RefName, id, {
                  reflogMessage: 'move',
                  ...(expected === '' ? {} : { expected: id }),
                }),
              );

              // Assert
              expect(result).toMatchObject({ code });
              expect(exitOf(theirs, script)).toBe(128);
              expect(worktreesOf(ours, word)).toEqual(before);
              expect(worktreesOf(theirs, word)).toEqual(before);
            },
            ROW_TIMEOUT,
          );
        },
      );
    },
  );

  describe.skipIf(!POSIX)('Given a bundle git made of a repository with raw names', () => {
    describe('When tsgit lists its heads', () => {
      it(
        'Then it lists the heads git lists',
        async () => {
          // Arrange
          const dir = seedRawBundleSource();
          const bundle = path.join(dir, '.git', 'all.bundle');
          git(dir, 'bundle', 'create', '-q', bundle, '--all');
          const sut = headsListedBy;

          // Act
          const result = await sut(dir, bundle);

          // Assert
          expect(result).toBe(headsReadByGit(dir, bundle));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!POSIX)('Given a bundle tsgit made of a repository with raw names', () => {
    describe('When git lists its heads', () => {
      it(
        'Then it lists the refs tsgit bundled, byte for byte',
        async () => {
          // Arrange
          const dir = seedRawBundleSource();
          const bundle = path.join(dir, '.git', 'ours.bundle');
          const sut = (repo: Repository) => repo.bundle.create({ all: true });

          // Act
          const result = await withRepository(dir, sut);

          // Assert
          writeFileSync(bundle, result.bytes);
          const theirs = headsReadByGit(dir, bundle);
          const bundled = result.refs.map(({ oid, name }) => `${oid} ${name}\n`).join('');
          expect(theirs).toBe(latin1(encodeEscaped(bundled)));
          expect(theirs).toContain(' refs/heads/caf\xe9\n');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(BACKENDS)('Given a %s repository whose config holds raw bytes', (backend) => {
    describe.each(CONFIG_LAYOUTS)('When git and tsgit each write it, with $layout', ({ of }) => {
      it.each(CONFIG_WRITES)(
        'Then the file tsgit leaves after it $label is git’s, byte for byte',
        async ({ script, ours }) => {
          // Arrange
          const seed = seedRawConfig(of);
          const row: Row = { label: script, seed, theirs: (dir) => shell(dir, script), ours };
          const sut = runRow;

          // Act
          const result = await sut(row, backend);

          // Assert
          expect(configBytesOf(result.ours)).toBe(configBytesOf(result.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(BACKENDS)('Given a %s repository with a user name that is not UTF-8', (backend) => {
    describe('When git and tsgit each commit', () => {
      it(
        'Then tsgit writes the commit and the log git writes',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut(RAW_NAME_COMMIT, backend);

          // Assert
          expect(commitBytesOf(ours)).toBe(commitBytesOf(theirs));
          expect(logsOf(ours)).toBe(logsOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(RAW_NAME_BACKENDS)(
    'Given a raw branch of a %s repository checked out with its upstream',
    (backend) => {
      describe.skipIf(!POSIX)('When git and tsgit each push with no refspec', () => {
        it(
          'Then both peers hold the same refs, and both repositories the same tracking ref',
          async () => {
            // Arrange
            const sut = runPlainPush;

            // Act
            const { ours, theirs, ourPeer, theirPeer } = await sut(backend);

            // Assert
            expect(refsOf(ourPeer)).toEqual(refsOf(theirPeer));
            expect(refsOf(ours)).toEqual(refsOf(theirs));
            expect(refsOf(ours).refs).toContain('refs/remotes/origin/caf\xe9 ');
          },
          ROW_TIMEOUT,
        );
      });

      describe.skipIf(!POSIX)('When git and tsgit each pull', () => {
        it(
          'Then tsgit leaves the refs git leaves',
          async () => {
            // Arrange
            const sut = runPlainPull;

            // Act
            const { ours, theirs } = await sut(backend);

            // Assert
            expect(refsOf(ours)).toEqual(refsOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a config that starts with a byte order mark before its first header', () => {
    describe('When it is read through the Node adapter', () => {
      it(
        'Then the first section is read, as git reads it',
        async () => {
          // Arrange
          const dir = seedMarkedConfig();
          const theirs = latin1(runGitBytes(['-C', dir, 'config', 'core.excludesfile']));
          const sut = readConfig;

          // Act
          const result = await sut(createNodeContext({ workDir: dir }));

          // Assert
          expect(latin1(encodeEscaped(`${result.core?.excludesFile}\n`))).toBe(theirs);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When its first section is renamed', () => {
      it(
        'Then no such section is found and the file is left alone, as git does',
        async () => {
          // Arrange
          const dir = seedMarkedConfig();
          const before = configBytesOf(dir);
          const theirs = tryRunGitWithExit([
            '-C',
            dir,
            'config',
            '--rename-section',
            'core',
            'misc',
          ]);
          const sut = renameConfigSection;

          // Act
          const result = await sut({
            ctx: createNodeContext({ workDir: dir }),
            oldName: 'core',
            newName: 'misc',
          }).catch((error: unknown) => (error as TsgitError).data);

          // Assert
          expect(theirs).toMatchObject({ exitCode: 128 });
          expect(result).toMatchObject({ code: 'CONFIG_SECTION_NOT_FOUND', name: 'core' });
          expect(configBytesOf(dir)).toBe(before);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
