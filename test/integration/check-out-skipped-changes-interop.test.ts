/**
 * Cross-tool interop — a stash apply or an autostash that checks out a changed skip-worktree path:
 * the file standing there is moved aside as <path>.stash.XXXXXX, the path is written with each
 * directory's .gitattributes from the work tree first, and a conflicted or indexed apply leaves
 * the skip-worktree bit git leaves.
 *
 * @proves
 *   surface:        stash, merge, rebase, pull, commit, cherry-pick, revert
 *   bucket:         cross-tool-interop
 *   unique:         a stash apply that checks out a changed skip-worktree path leaves git's side copy, bytes and bit
 *   interopSurface: stash
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StashApplyResult, StashPopResult } from '../../src/application/commands/stash.js';
import { TsgitError } from '../../src/domain/error.js';
import { type OpenNodeRepositoryOptions, openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport } from './http-backend-transport.js';
import {
  GIT_AVAILABLE,
  git,
  makePeerPair,
  type PeerPair,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { IDENTITY_CONFIG, POSIX } from './merge-twin-fixtures.js';
import { pullState, stopState } from './rename-twin-fixtures.js';
import { settleNonRacy } from './skip-worktree-uptodate-fixtures.js';
import { EPOCH, MERGE_ENV } from './virtual-base-fixtures.js';

type Files = Readonly<Record<string, string | undefined>>;
/** What tsgit returned: its kind, or a refusal's data. */
type Outcome = {
  readonly kind: string;
  readonly movedAside?: ReadonlyArray<{ readonly path: string; readonly to: string }>;
};

interface SkippedConsumer {
  readonly command: string;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository, dir: string) => Promise<Outcome>;
  readonly open?: (dir: string) => OpenNodeRepositoryOptions;
  /** Selects the pull state and opens through the backend transport. */
  readonly pulled?: boolean;
  /** The command prints git's warning for each file it moves aside, and tsgit reports it. */
  readonly reportsMovedAside?: boolean;
}

interface Seed {
  readonly label: string;
  /** Builds the repository in the peer with git, before the copy. */
  readonly build: (dir: string) => void;
  /** Run in each copy after settleNonRacy (a bit set after the copy's refresh). */
  readonly afterCopy?: (dir: string) => void;
  /** A work-tree change the row must see disagree with the index. */
  readonly disagrees?: boolean;
  readonly posixOnly?: boolean;
}

interface Row {
  readonly seed: Seed;
  readonly consumer: SkippedConsumer;
  readonly expected: readonly [
    exitCode: number,
    outcome: string | Readonly<Record<string, unknown>>,
  ];
  /** The paths each tool must have moved aside, sorted. */
  readonly setAside: ReadonlyArray<string>;
  /** onDisk value expected at each named path in ours, side copies named `<path>.stash.XXXXXX`. */
  readonly holds?: (peer: string) => Readonly<Record<string, string | undefined>>;
  /** ls-files -v tag expected for each named path. */
  readonly tags?: Readonly<Record<string, string>>;
}

const SIDE_COPY = /^(.+)\.stash\.[A-Za-z0-9]{6}$/;
const NAMED = '$1.stash.XXXXXX';
const PULLED = 'pulled.git';
const PULLED_URL = `https://example.com/${PULLED}`;
const NO_EDITOR = ['-c', 'core.editor=true', '-c', 'sequence.editor=true'];
const FILTER_SMUDGE = 'tr a-z A-Z';

/** Every name new since the command started that carries `.stash`, split by whether it has git's shape. */
const withSideCopiesNamed = (files: Files, planted: ReadonlySet<string>) => {
  const fresh = Object.keys(files).filter((name) => !planted.has(name) && name.includes('.stash'));
  const sides = fresh.filter((name) => SIDE_COPY.test(name));
  const strays = fresh.filter((name) => !SIDE_COPY.test(name));
  const setAside = sides.map((name) => name.replace(SIDE_COPY, '$1')).sort();
  const named = Object.fromEntries(
    Object.entries(files).map(([name, held]) => [
      sides.includes(name) ? name.replace(SIDE_COPY, NAMED) : name,
      held,
    ]),
  );
  return { setAside, strays, files: named };
};

const put = (dir: string, name: string, text: string): void => {
  const at = path.join(dir, name);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, text);
};

const drop = (dir: string, name: string): void =>
  rmSync(path.join(dir, name), { recursive: true, force: true });

const commitAll = (dir: string, message: string): void => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
};

const startRepository = (dir: string): void => {
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of IDENTITY_CONFIG) git(dir, 'config', key, value);
  git(dir, 'config', 'filter.x.smudge', FILTER_SMUDGE);
};

const flag = (dir: string, ...names: ReadonlyArray<string>): void => {
  git(dir, 'update-index', '--skip-worktree', ...names);
};

/** Stashes the work tree, then hides `names` and removes their files. */
const stashThenHide = (dir: string, ...names: ReadonlyArray<string>): void => {
  git(dir, 'stash', 'push', '-q');
  flag(dir, ...names);
  for (const name of names) drop(dir, name);
};

/* ---- the stash matrix ---- */

const NONE = '# none\n';
const RAW = 'y $Id$\n';
const CRLF = 'y $Id$\r\n';
const UPPER = 'Y $ID$\n';
/** The blob git hashes for the ident expansion: the stash's own `p`, with the `$Id$` unexpanded. */
const RAW_BLOB_ID = createHash('sha1')
  .update(`blob ${Buffer.byteLength(RAW)}\0${RAW}`)
  .digest('hex');
const IDENT = `y $Id: ${RAW_BLOB_ID} $\n`;

interface Conversion {
  readonly name: string;
  readonly rule: string;
  readonly posixOnly: boolean;
  readonly converted: string;
}

const CONVERSIONS: ReadonlyArray<Conversion> = [
  { name: 'line ending conversion', rule: '* text eol=crlf\n', posixOnly: false, converted: CRLF },
  { name: 'ident expansion', rule: '* ident\n', posixOnly: false, converted: IDENT },
  { name: 'a named filter', rule: 'p filter=x\n', posixOnly: true, converted: UPPER },
  { name: 'an every path filter', rule: '* filter=x\n', posixOnly: true, converted: UPPER },
];

interface Mode {
  readonly name: string;
  readonly committed: (rule: string) => string;
  readonly stashWrites?: (rule: string) => string;
  readonly after?: (dir: string, rule: string) => void;
  readonly disagrees: boolean;
  /** Whether the path holds the converted bytes or the raw ones. */
  readonly path: Bytes;
  /** Whether the side copy holds the converted bytes or the raw ones. */
  readonly side: Bytes;
}

type Bytes = 'converted' | 'raw';

const MODES: Readonly<Record<string, Mode>> = {
  deleted: {
    name: 'a deleted gitattributes file',
    committed: (rule) => rule,
    after: (dir) => drop(dir, '.gitattributes'),
    disagrees: true,
    path: 'converted',
    side: 'converted',
  },
  control: {
    name: 'an unchanged gitattributes file',
    committed: (rule) => rule,
    disagrees: false,
    path: 'converted',
    side: 'converted',
  },
  stashAdds: {
    name: 'a stash adding the rule',
    committed: () => NONE,
    stashWrites: (rule) => rule,
    disagrees: false,
    path: 'converted',
    side: 'converted',
  },
  drops: {
    name: 'an unstaged edit dropping the rule',
    committed: (rule) => rule,
    after: (dir) => put(dir, '.gitattributes', NONE),
    disagrees: true,
    path: 'raw',
    side: 'converted',
  },
  adds: {
    name: 'an unstaged edit adding the rule',
    committed: () => NONE,
    after: (dir, rule) => put(dir, '.gitattributes', rule),
    disagrees: true,
    path: 'converted',
    side: 'raw',
  },
  stashAddsSelfSmudged: {
    name: 'a stash adding the rule it smudges itself with',
    committed: () => NONE,
    stashWrites: (rule) => rule,
    disagrees: false,
    path: 'raw',
    side: 'converted',
  },
  stashDrops: {
    name: 'a stash dropping the rule',
    committed: (rule) => rule,
    stashWrites: () => NONE,
    disagrees: false,
    path: 'raw',
    side: 'raw',
  },
};

const stashMatrixSeed = (conversion: Conversion, mode: Mode): Seed => ({
  label: `${conversion.name} with ${mode.name}`,
  posixOnly: conversion.posixOnly,
  disagrees: mode.disagrees,
  build: (dir) => {
    startRepository(dir);
    put(dir, '.gitattributes', mode.committed(conversion.rule));
    put(dir, 'keep', 'keep\n');
    put(dir, 'p', 'x $Id$\n');
    commitAll(dir, 'base');
    put(dir, 'p', RAW);
    if (mode.stashWrites !== undefined)
      put(dir, '.gitattributes', mode.stashWrites(conversion.rule));
    stashThenHide(dir, 'p');
    mode.after?.(dir, conversion.rule);
  },
});

const holdsOfMatrix =
  (conversion: Conversion, mode: Mode) => (): Readonly<Record<string, string>> => {
    const bytesOf = (held: Bytes): string => (held === 'converted' ? conversion.converted : RAW);
    return {
      p: `plain ${bytesOf(mode.path)}`,
      'p.stash.XXXXXX': `plain ${bytesOf(mode.side)}`,
    };
  };

const APPLIED: Row['expected'] = [0, 'applied'];
const OVERWRITE: Row['expected'] = [
  128,
  {
    code: 'STASH_APPLY_WOULD_OVERWRITE',
    paths: ['.gitattributes'],
    localChanges: ['.gitattributes'],
    untracked: [],
  },
];

const stashOutcome = (result: StashApplyResult | StashPopResult): Outcome =>
  'movedAside' in result
    ? { kind: result.kind, movedAside: result.movedAside }
    : { kind: result.kind };

const STASH: ReadonlyArray<SkippedConsumer> = [
  {
    command: 'stash apply',
    git: ['stash', 'apply'],
    run: (repo) => repo.stash.apply({}).then(stashOutcome),
    reportsMovedAside: true,
  },
  {
    command: 'stash pop',
    git: ['stash', 'pop'],
    run: (repo) => repo.stash.pop({}).then(stashOutcome),
    reportsMovedAside: true,
  },
];

const MATRIX_CELLS: ReadonlyArray<readonly [conversion: number, mode: keyof typeof MODES]> = [
  ...[0, 1, 2, 3].flatMap(
    (c) =>
      [
        [c, 'deleted'],
        [c, 'control'],
        [c, 'stashDrops'],
      ] as const,
  ),
  ...[0, 1, 2].map((c) => [c, 'stashAdds'] as const),
  ...[0, 1, 2, 3].flatMap(
    (c) =>
      [
        [c, 'drops'],
        [c, 'adds'],
      ] as const,
  ),
  [3, 'stashAddsSelfSmudged'] as const,
];

const MATRIX_ROWS: ReadonlyArray<Row> = MATRIX_CELLS.flatMap(([c, key]) => {
  const conversion = CONVERSIONS[c];
  const mode = MODES[key];
  if (conversion === undefined || mode === undefined) return [];
  const refuses = key === 'stashDrops' && c === 3;
  return STASH.map((consumer) => ({
    seed: stashMatrixSeed(conversion, mode),
    consumer,
    expected: refuses ? OVERWRITE : APPLIED,
    setAside: refuses ? [] : ['p'],
    ...(refuses ? {} : { holds: holdsOfMatrix(conversion, mode) }),
  }));
});

/* ---- the autostash rows ---- */

interface Shape {
  readonly name: string;
  readonly history: 'ahead' | 'conflicted' | 'picked' | 'upToDate';
  readonly stop?: 'merge' | 'rebase';
  readonly resolved?: boolean;
  readonly occupied?: boolean;
  readonly remote?: boolean;
  /** The staged change also sets `.gitattributes` to the every path filter. */
  readonly stagedFilter?: boolean;
}

const buildHistory = (dir: string, shape: Shape): void => {
  put(dir, '.gitattributes', shape.stagedFilter === true ? NONE : '* text eol=crlf\n');
  put(dir, 'keep', 'keep\n');
  put(dir, 'p', 'x $Id$\n');
  if (shape.history === 'conflicted') put(dir, 'c', 'c\n');
  commitAll(dir, 'base');
  if (shape.history === 'upToDate') git(dir, 'branch', 'u');
  if (shape.history === 'ahead' || shape.history === 'picked') {
    git(dir, 'checkout', '-q', '-b', 'u');
    put(dir, 'n', 'n\n');
    commitAll(dir, 'theirs');
    git(dir, 'checkout', '-q', 'main');
  }
  if (shape.history === 'conflicted') {
    git(dir, 'checkout', '-q', '-b', 'u');
    put(dir, 'c', 'theirs\n');
    put(dir, 'n', 'n\n');
    commitAll(dir, 'theirs');
    git(dir, 'checkout', '-q', 'main');
    put(dir, 'c', 'ours\n');
    commitAll(dir, 'ours');
  }
  if (shape.history === 'picked') {
    put(dir, 'o', 'o\n');
    commitAll(dir, 'picked');
  }
};

const configureRemote = (dir: string): void => {
  git(dir, 'config', 'remote.origin.url', PULLED_URL);
  git(dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(dir, 'config', 'branch.main.remote', 'origin');
  git(dir, 'config', 'branch.main.merge', 'refs/heads/u');
  git(dir, 'clone', '-q', '--bare', '.', path.join('.git', PULLED));
};

const stopAt = (dir: string, shape: Shape): void => {
  if (shape.stop === undefined) return;
  const args =
    shape.stop === 'merge' ? ['merge', '--autostash', 'u'] : ['rebase', '--autostash', 'u'];
  const stopped = tryRunGitWithExit(['-C', dir, ...NO_EDITOR, ...args], { env: MERGE_ENV });
  expect(stopped.exitCode).toBe(1);
  if (shape.resolved !== true) return;
  put(dir, 'c', 'resolved\n');
  git(dir, 'add', 'c');
};

/** A stop leaves the hidden file written again; once the index is refreshed git refuses to apply over it. */
const changeAttributes = (dir: string, shape: Shape): void => {
  if (shape.stagedFilter !== true) {
    put(dir, '.gitattributes', NONE);
    return;
  }
  put(dir, '.gitattributes', '* filter=x\n');
  git(dir, 'add', '.gitattributes');
};

const autostashSeed = (shape: Shape): Seed => ({
  label: shape.name,
  ...(shape.stagedFilter === true ? { posixOnly: true } : {}),
  ...(shape.stop === undefined ? {} : { afterCopy: (dir: string) => drop(dir, 'p') }),
  build: (dir) => {
    startRepository(dir);
    buildHistory(dir, shape);
    if (shape.remote === true) configureRemote(dir);
    put(dir, 'p', RAW);
    git(dir, 'add', 'p');
    flag(dir, 'p');
    drop(dir, 'p');
    changeAttributes(dir, shape);
    if (shape.occupied === true) put(dir, 'n', 'untracked\n');
    stopAt(dir, shape);
  },
});

const integrated = (result: Awaited<ReturnType<Repository['pull']>>) =>
  result.integration === 'merge' ? result.merge : result.rebase;

const PULL = {
  open: (dir: string): OpenNodeRepositoryOptions => ({
    transport: backendTransport(path.join(dir, '.git')),
    config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] },
  }),
  pulled: true,
} as const;
const PULL_GIT = ['-c', `url..git/${PULLED}.insteadOf=${PULLED_URL}`, 'pull'];

const CONSUMERS = {
  merge: {
    command: 'merge --autostash',
    git: ['merge', '--autostash', 'u'],
    run: (repo) => repo.merge.run({ rev: 'u', autostash: true }).then(({ kind }) => ({ kind })),
  },
  rebase: {
    command: 'rebase --autostash',
    git: ['rebase', '--autostash', 'u'],
    run: (repo) =>
      repo.rebase.run({ upstream: 'u', autostash: true }).then(({ kind }) => ({ kind })),
  },
  pullMerging: {
    ...PULL,
    command: 'pull --autostash',
    git: [...PULL_GIT, '--autostash', '--no-rebase', '--no-edit'],
    run: (repo) =>
      repo.pull({ rebase: false, autostash: true }).then((r) => ({ kind: integrated(r).kind })),
  },
  pullRebasing: {
    ...PULL,
    command: 'pull --rebase --autostash',
    git: [...PULL_GIT, '--rebase', '--autostash'],
    run: (repo) =>
      repo.pull({ rebase: true, autostash: true }).then((r) => ({ kind: integrated(r).kind })),
  },
  commit: {
    command: 'commit',
    git: ['commit', '-q', '-m', 'merged'],
    run: (repo) => repo.commit({ message: 'merged' }).then(() => ({ kind: 'committed' })),
  },
  mergeAbort: {
    command: 'merge --abort',
    git: ['merge', '--abort'],
    run: (repo) => repo.merge.abort().then(() => ({ kind: 'aborted' })),
  },
  mergeContinue: {
    command: 'merge --continue',
    git: ['merge', '--continue'],
    run: (repo) => repo.merge.continue().then(() => ({ kind: 'committed' })),
  },
  rebaseContinue: {
    command: 'rebase --continue',
    git: ['rebase', '--continue'],
    run: (repo) => repo.rebase.continue().then(({ kind }) => ({ kind })),
  },
  rebaseSkip: {
    command: 'rebase --skip',
    git: ['rebase', '--skip'],
    run: (repo) => repo.rebase.skip().then(({ kind }) => ({ kind })),
  },
  rebaseAbort: {
    command: 'rebase --abort',
    git: ['rebase', '--abort'],
    run: (repo) => repo.rebase.abort().then(() => ({ kind: 'aborted' })),
  },
  interactive: {
    command: 'rebase -i --autostash',
    git: ['rebase', '-i', '--autostash', 'u'],
    run: (repo, dir) =>
      repo.rebase
        .run({
          upstream: 'u',
          autostash: true,
          interactive: [{ action: 'pick', oid: git(dir, 'rev-parse', 'main').trim() }],
        })
        .then(({ kind }) => ({ kind })),
  },
} satisfies Record<string, SkippedConsumer>;

const OCCUPIED: Row['expected'] = [
  1,
  { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['n'] },
];
const DROPS_HOLD = (): Readonly<Record<string, string>> => ({
  p: `plain ${RAW}`,
  'p.stash.XXXXXX': `plain ${RAW}`,
  '.gitattributes': `plain ${NONE}`,
});

const FILTER_HOLD = (): Readonly<Record<string, string>> => ({
  p: `plain ${RAW}`,
  'p.stash.XXXXXX': `plain ${UPPER}`,
  '.gitattributes': `plain * FILTER=X\n`,
});

const autostashRow = (shape: Shape, consumer: SkippedConsumer, kind: Row['expected']): Row => ({
  seed: autostashSeed(shape),
  consumer,
  expected: kind,
  setAside: ['p'],
  holds: shape.stagedFilter === true ? FILTER_HOLD : DROPS_HOLD,
  tags: { p: 'H' },
});

const AHEAD: Shape = { name: 'a branch ahead', history: 'ahead' };
const AHEAD_REMOTE: Shape = { name: 'a branch ahead on a remote', history: 'ahead', remote: true };
const MERGE_STOP: Shape = { name: 'a conflicted merge stop', history: 'conflicted', stop: 'merge' };
const REBASE_STOP: Shape = {
  name: 'a conflicted rebase stop',
  history: 'conflicted',
  stop: 'rebase',
};
const PICKED: Shape = { name: 'a picked commit', history: 'picked' };

type AutostashCase = readonly [Shape, SkippedConsumer, Row['expected']];

const AUTOSTASH_CASES: ReadonlyArray<AutostashCase> = [
  [AHEAD, CONSUMERS.merge, [0, 'fast-forward']],
  [AHEAD, CONSUMERS.rebase, [0, 'rebased']],
  [AHEAD_REMOTE, CONSUMERS.pullMerging, [0, 'fast-forward']],
  [AHEAD_REMOTE, CONSUMERS.pullRebasing, [0, 'fast-forward']],
  [
    { ...MERGE_STOP, name: 'a resolved merge stop', resolved: true },
    CONSUMERS.commit,
    [0, 'committed'],
  ],
  [MERGE_STOP, CONSUMERS.mergeAbort, [0, 'aborted']],
  [
    { ...MERGE_STOP, name: 'a resolved merge stop', resolved: true },
    CONSUMERS.mergeContinue,
    [0, 'committed'],
  ],
  [
    { ...REBASE_STOP, name: 'a resolved rebase stop', resolved: true },
    CONSUMERS.rebaseContinue,
    [0, 'rebased'],
  ],
  [REBASE_STOP, CONSUMERS.rebaseSkip, [0, 'rebased']],
  [REBASE_STOP, CONSUMERS.rebaseAbort, [0, 'aborted']],
  [PICKED, CONSUMERS.interactive, [0, 'rebased']],
  [
    { name: 'a branch already contained', history: 'upToDate' },
    CONSUMERS.rebase,
    [0, 'up-to-date'],
  ],
  [{ ...AHEAD, name: 'an occupied path', occupied: true }, CONSUMERS.rebase, OCCUPIED],
  [{ ...PICKED, name: 'an occupied picked path', occupied: true }, CONSUMERS.interactive, OCCUPIED],
  [{ ...AHEAD, name: 'an occupied merge path', occupied: true }, CONSUMERS.merge, OCCUPIED],
];

const withStagedFilter = ([shape, consumer, kind]: AutostashCase): AutostashCase => [
  { ...shape, name: `${shape.name} under a staged filter`, stagedFilter: true },
  consumer,
  kind,
];

const AUTOSTASH_ROWS: ReadonlyArray<Row> = [
  ...AUTOSTASH_CASES,
  ...AUTOSTASH_CASES.map(withStagedFilter),
].map(([shape, consumer, kind]) => autostashRow(shape, consumer, kind));

/* ---- the side-copy rows ---- */

const BASE_NONE = (dir: string): void => {
  startRepository(dir);
  put(dir, '.gitattributes', NONE);
  put(dir, 'keep', 'keep\n');
  put(dir, 'p', 'x\n');
  commitAll(dir, 'base');
};

const WHY = 'y\n';
const PLAIN_Y = `plain ${WHY}`;
const PLANTED = {
  'p.stash.AAAAAA': 'plain old\n',
  'p.stash.BBBBBB': 'empty directory',
  'p.stash': 'plain z\n',
};

interface SideCopy {
  readonly seed: Seed;
  readonly setAside: ReadonlyArray<string>;
  readonly holds: Readonly<Record<string, string | undefined>>;
  readonly tags: Readonly<Record<string, string>>;
}

const SIDE_COPIES: ReadonlyArray<SideCopy> = [
  {
    seed: {
      label: 'an absent executable',
      build: (dir) => {
        BASE_NONE(dir);
        chmodSync(path.join(dir, 'p'), 0o755);
        commitAll(dir, 'exec');
        put(dir, 'p', WHY);
        stashThenHide(dir, 'p');
      },
    },
    setAside: ['p'],
    holds: { p: `exec ${WHY}`, 'p.stash.XXXXXX': `exec ${WHY}` },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'an absent symbolic link',
      posixOnly: true,
      build: (dir) => {
        startRepository(dir);
        put(dir, '.gitattributes', NONE);
        symlinkSync('x', path.join(dir, 'p'));
        commitAll(dir, 'base');
        drop(dir, 'p');
        symlinkSync('y', path.join(dir, 'p'));
        stashThenHide(dir, 'p');
      },
    },
    setAside: ['p'],
    holds: { p: 'link y', 'p.stash.XXXXXX': 'link y' },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a present clean file flagged after the refresh',
      afterCopy: (dir) => flag(dir, 'p'),
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'p', WHY);
        git(dir, 'stash', 'push', '-q');
      },
    },
    setAside: ['p'],
    holds: { p: PLAIN_Y, 'p.stash.XXXXXX': PLAIN_Y },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'planted names',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'p', WHY);
        stashThenHide(dir, 'p');
        put(dir, 'p.stash.AAAAAA', 'old\n');
        mkdirSync(path.join(dir, 'p.stash.BBBBBB'));
        put(dir, 'p.stash', 'z\n');
      },
    },
    setAside: ['p'],
    holds: { ...PLANTED, p: PLAIN_Y, 'p.stash.XXXXXX': PLAIN_Y },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'two paths',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'q', 'x\n');
        commitAll(dir, 'second');
        put(dir, 'p', WHY);
        put(dir, 'q', WHY);
        stashThenHide(dir, 'p', 'q');
      },
    },
    setAside: ['p', 'q'],
    holds: { p: PLAIN_Y, q: PLAIN_Y, 'p.stash.XXXXXX': PLAIN_Y, 'q.stash.XXXXXX': PLAIN_Y },
    tags: { p: 'H', q: 'H' },
  },
  {
    seed: {
      label: 'a nested path with its parents removed',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'd/e/p', 'x\n');
        commitAll(dir, 'nested');
        put(dir, 'd/e/p', WHY);
        stashThenHide(dir, 'd/e/p');
        drop(dir, 'd');
      },
    },
    setAside: ['d/e/p'],
    holds: { 'd/e/p': PLAIN_Y, 'd/e/p.stash.XXXXXX': PLAIN_Y },
    tags: { 'd/e/p': 'H' },
  },
  {
    seed: {
      label: 'a path outside a cone',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 's/p', 'x\n');
        commitAll(dir, 'outside');
        put(dir, 's/p', WHY);
        git(dir, 'stash', 'push', '-q');
        git(dir, 'sparse-checkout', 'set', '--cone', 'other');
      },
    },
    setAside: [],
    holds: { 's/p': PLAIN_Y },
    tags: { 's/p': 'H' },
  },
  {
    seed: {
      label: 'a present path under hand written patterns',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 's/p', 'x\n');
        commitAll(dir, 'outside');
        put(dir, 's/p', WHY);
        git(dir, 'stash', 'push', '-q');
        git(dir, 'config', 'core.sparseCheckout', 'true');
        git(dir, 'config', 'core.sparseCheckoutCone', 'true');
        put(dir, '.git/info/sparse-checkout', '/*\n!/*/\n');
      },
    },
    setAside: [],
    holds: { 's/p': undefined },
    tags: { 's/p': 'H' },
  },
];

const SIDE_COPY_ROWS: ReadonlyArray<Row> = SIDE_COPIES.flatMap((one) =>
  STASH.map((consumer) => ({
    seed: one.seed,
    consumer,
    expected: APPLIED,
    setAside: one.setAside,
    holds: () => one.holds,
    tags: one.tags,
  })),
);

/* ---- the indexed apply ---- */

const INDEXED: ReadonlyArray<SkippedConsumer> = [
  {
    command: 'stash apply --index',
    git: ['stash', 'apply', '--index'],
    run: (repo) => repo.stash.apply({ restoreIndex: true }).then(stashOutcome),
    reportsMovedAside: true,
  },
  {
    command: 'stash pop --index',
    git: ['stash', 'pop', '--index'],
    run: (repo) => repo.stash.pop({ restoreIndex: true }).then(stashOutcome),
    reportsMovedAside: true,
  },
];

const stage = (dir: string, name: string, text: string): void => {
  put(dir, name, text);
  git(dir, 'add', name);
};

const stashRefused = (paths: ReadonlyArray<string>): Row['expected'] => [
  128,
  { code: 'STASH_APPLY_WOULD_OVERWRITE', paths, localChanges: paths, untracked: [] },
];

/** `p` staged as `y`, stashed, then flagged and removed. */
const stagedAndHidden = (dir: string): void => {
  BASE_NONE(dir);
  stage(dir, 'p', WHY);
  stashThenHide(dir, 'p');
};

/** `p` staged as `y` and stashed; `afterCopy` flags it once the copy has refreshed. */
const stagedThenFlagged = (dir: string): void => {
  BASE_NONE(dir);
  stage(dir, 'p', WHY);
  git(dir, 'stash', 'push', '-q');
};

const flagP = (dir: string): void => flag(dir, 'p');

const flagThenEdit = (text: string) => (dir: string) => {
  flagP(dir);
  put(dir, 'p', text);
};

/** A path outside the cone, committed as `x`, then changed by `change`, stashed and left outside. */
const outsideCone =
  (change: (dir: string) => void, narrow: ReadonlyArray<string>) => (dir: string) => {
    BASE_NONE(dir);
    put(dir, 's/p', 'x\n');
    commitAll(dir, 'outside');
    change(dir);
    git(dir, 'stash', 'push', '-q');
    git(dir, 'sparse-checkout', ...narrow);
  };

/** The ledger shape: `a/f` staged as `f2` over a work tree holding `held`, `a` outside the cone. */
const ledgerShape = (held: string, narrow: ReadonlyArray<string>) => (dir: string) => {
  BASE_NONE(dir);
  put(dir, 'a/f', 'f0\n');
  put(dir, 'b/x', 'b\n');
  commitAll(dir, 'dirs');
  git(dir, 'sparse-checkout', ...narrow);
  git(dir, 'update-index', '--no-skip-worktree', 'a/f');
  put(dir, 'a/f', held);
  const outside = mkdtempSync(path.join(tmpdir(), 'staged-blob-'));
  writeFileSync(path.join(outside, 'blob'), 'f2\n');
  const id = git(dir, 'hash-object', '-w', path.join(outside, 'blob')).trim();
  rmSync(outside, { recursive: true, force: true });
  git(dir, 'update-index', '--cacheinfo', `100644,${id},a/f`);
  git(dir, 'stash', 'push', '-q');
};

const CONE_B = ['set', '--cone', 'b'];
const NO_CONE_B = ['set', '--no-cone', '/b/'];

interface IndexedCell {
  readonly seed: Seed;
  readonly expected: Row['expected'];
  readonly holds?: Readonly<Record<string, string | undefined>>;
  readonly tags: Readonly<Record<string, string>>;
}

const INDEXED_CELLS: ReadonlyArray<IndexedCell> = [
  {
    seed: { label: 'a staged path flagged and absent', build: stagedAndHidden },
    expected: APPLIED,
    holds: { p: PLAIN_Y },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a staged path present and clean, flagged after the refresh',
      build: stagedThenFlagged,
      afterCopy: flagP,
    },
    expected: APPLIED,
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a staged path flagged and present with an edit',
      build: stagedThenFlagged,
      afterCopy: flagThenEdit('local\n'),
    },
    expected: stashRefused(['p']),
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a staged path flagged and present with the staged bytes',
      build: stagedThenFlagged,
      afterCopy: flagThenEdit(WHY),
    },
    expected: stashRefused(['p']),
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a path changed only in the work tree, another path staged',
      build: (dir) => {
        BASE_NONE(dir);
        stage(dir, 'keep', 'k2\n');
        put(dir, 'p', WHY);
        stashThenHide(dir, 'p');
      },
    },
    expected: APPLIED,
    holds: { p: PLAIN_Y },
    tags: { p: 'S' },
  },
  {
    seed: {
      label: 'the ledger shape with the base in the work tree',
      build: ledgerShape('f0\n', CONE_B),
    },
    expected: APPLIED,
    holds: { 'a/f': undefined },
    tags: { 'a/f': 'H' },
  },
  {
    seed: {
      label: 'a staged path edited afterwards',
      build: (dir) => {
        BASE_NONE(dir);
        stage(dir, 'p', WHY);
        put(dir, 'p', 'z\n');
        stashThenHide(dir, 'p');
      },
    },
    expected: APPLIED,
    holds: { p: 'plain z\n' },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a flagged path the stash leaves alone',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'q', 'x\n');
        commitAll(dir, 'second');
        stage(dir, 'p', WHY);
        stashThenHide(dir, 'q');
      },
    },
    expected: APPLIED,
    tags: { q: 'S' },
  },
  {
    seed: {
      label: 'a staged path outside a cone',
      build: outsideCone((dir) => stage(dir, 's/p', WHY), ['set', '--cone', 'other']),
    },
    expected: APPLIED,
    holds: { 's/p': undefined },
    tags: { 's/p': 'S' },
  },
  {
    seed: {
      label: 'a staged path outside a non-cone pattern',
      build: outsideCone((dir) => stage(dir, 's/p', WHY), ['set', '--no-cone', '/keep']),
    },
    expected: APPLIED,
    holds: { 's/p': undefined },
    tags: { 's/p': 'S' },
  },
  {
    seed: {
      label: 'a staged path inside a cone flagged by hand',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'other/o', 'o\n');
        commitAll(dir, 'inside');
        stage(dir, 'p', WHY);
        git(dir, 'stash', 'push', '-q');
        git(dir, 'sparse-checkout', 'set', '--cone', 'other');
        flagP(dir);
        drop(dir, 'p');
      },
    },
    expected: APPLIED,
    holds: { p: PLAIN_Y },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'a path outside a cone changed only in the work tree, another path staged',
      build: outsideCone(
        (dir) => {
          stage(dir, 'keep', 'k2\n');
          put(dir, 's/p', WHY);
        },
        ['set', '--cone', 'other'],
      ),
    },
    expected: APPLIED,
    holds: { 's/p': undefined },
    tags: { 's/p': 'S' },
  },
  {
    seed: {
      label: 'a staged addition removed from the work tree',
      build: (dir) => {
        BASE_NONE(dir);
        stage(dir, 'n', 'n\n');
        drop(dir, 'n');
        git(dir, 'stash', 'push', '-q');
      },
    },
    expected: APPLIED,
    holds: { n: 'plain n\n' },
    tags: { n: 'H' },
  },
  {
    seed: {
      label: 'a staged addition outside a cone',
      build: outsideCone(
        (dir) => {
          stage(dir, 's/n', 'n\n');
          drop(dir, 's/n');
        },
        ['set', '--cone', 'other'],
      ),
    },
    expected: APPLIED,
    holds: { 's/n': undefined },
    tags: { 's/n': 'S' },
  },
  {
    seed: {
      label: 'a staged change that does not apply',
      build: (dir) => {
        BASE_NONE(dir);
        stage(dir, 'keep', 'k1\n');
        stage(dir, 'p', WHY);
        git(dir, 'stash', 'push', '-q');
        put(dir, 'keep', 'k2\n');
        commitAll(dir, 'keep moves');
        flag(dir, 'p');
        drop(dir, 'p');
      },
    },
    expected: [128, { code: 'STASH_INDEX_CONFLICT', paths: ['keep'] }],
    tags: { p: 'S' },
  },
  {
    seed: {
      label: 'a work tree merge that conflicts',
      build: (dir) => {
        BASE_NONE(dir);
        put(dir, 'keep', 'k1\n');
        stage(dir, 'p', WHY);
        git(dir, 'stash', 'push', '-q');
        put(dir, 'keep', 'k2\n');
        commitAll(dir, 'keep moves');
        flag(dir, 'p');
        drop(dir, 'p');
      },
    },
    expected: [1, 'conflict'],
    holds: { p: PLAIN_Y },
    tags: { p: 'H' },
  },
  {
    seed: {
      label: 'the ledger shape with the stash work tree changed',
      build: ledgerShape('f1\n', CONE_B),
    },
    expected: APPLIED,
    holds: { 'a/f': undefined },
    tags: { 'a/f': 'S' },
  },
  {
    seed: {
      label: 'the ledger shape under a non-cone pattern',
      build: ledgerShape('f1\n', NO_CONE_B),
    },
    expected: APPLIED,
    holds: { 'a/f': undefined },
    tags: { 'a/f': 'S' },
  },
];

const INDEXED_ROWS: ReadonlyArray<Row> = INDEXED_CELLS.flatMap((cell) =>
  INDEXED.map((consumer) => ({
    seed: cell.seed,
    consumer,
    expected: cell.expected,
    setAside: [],
    holds: () => cell.holds ?? {},
    tags: cell.tags,
  })),
);

/* ---- the conflict stops ---- */

const CONFLICT: Row['expected'] = [1, 'conflict'];
const STASH_STOP: Readonly<Record<string, string>> = { keep: 'k stash\n', p: 'y\n' };

/** `keep` changed by the stash and by main, so applying the stash stops on it. */
const conflictStash = (
  dir: string,
  committed: Readonly<Record<string, string>> = {},
  stashed: Readonly<Record<string, string>> = STASH_STOP,
): void => {
  startRepository(dir);
  put(dir, 'keep', 'k\n');
  put(dir, 'p', 'x\n');
  for (const [name, text] of Object.entries(committed)) put(dir, name, text);
  commitAll(dir, 'base');
  for (const [name, text] of Object.entries(stashed)) put(dir, name, text);
  git(dir, 'stash', 'push', '-q');
  put(dir, 'keep', 'k main\n');
  commitAll(dir, 'main');
};

const flagThenRemove =
  (...names: ReadonlyArray<string>) =>
  (dir: string): void => {
    flag(dir, ...names);
    for (const name of names) drop(dir, name);
  };

const assumeThenFlag = (dir: string): void => {
  git(dir, 'update-index', '--assume-unchanged', 'p');
  flag(dir, 'p');
};

interface StopCell {
  readonly seed: Seed;
  readonly expected?: Row['expected'];
  readonly holds?: Readonly<Record<string, string | undefined>>;
  readonly tags: Readonly<Record<string, string>>;
}

const stashStop = (
  label: string,
  build: (dir: string) => void,
  afterCopy?: (dir: string) => void,
): Seed => ({ label, build, ...(afterCopy === undefined ? {} : { afterCopy }) });

const flaggedStashStop = (label: string, hide: (dir: string) => void): Seed =>
  stashStop(label, (dir) => {
    conflictStash(dir);
    hide(dir);
  });

const afterNarrowing =
  (narrow: ReadonlyArray<string>) =>
  (dir: string): void => {
    conflictStash(dir, { 's/p': 'x\n' }, { keep: 'k stash\n', 's/p': 'y\n' });
    git(dir, 'sparse-checkout', ...narrow);
  };

const STASH_STOP_CELLS: ReadonlyArray<StopCell> = [
  {
    seed: flaggedStashStop('a stash conflict over a flagged absent path', flagThenRemove('p')),
    holds: { p: PLAIN_Y },
    tags: { p: 'S' },
  },
  {
    seed: stashStop('a stash conflict over a flagged clean path', conflictStash, flagP),
    holds: { p: PLAIN_Y },
    tags: { p: 'S' },
  },
  {
    seed: stashStop('a stash conflict over a flagged path and a flagged untouched path', (dir) => {
      conflictStash(dir, { q: 'x\n' });
      flagThenRemove('p', 'q')(dir);
    }),
    holds: { p: PLAIN_Y, q: undefined },
    tags: { p: 'S', q: 'S' },
  },
  {
    seed: stashStop('a stash conflict beside a flagged untouched path', (dir) => {
      conflictStash(dir, { q: 'x\n' }, { keep: 'k stash\n' });
      flagThenRemove('q')(dir);
    }),
    tags: { q: 'S' },
  },
  {
    seed: flaggedStashStop(
      'a stash conflict over a flagged absent conflicted path',
      flagThenRemove('keep'),
    ),
    tags: {},
  },
  {
    seed: stashStop(
      'a stash conflict over a flagged present conflicted path',
      conflictStash,
      (dir) => flag(dir, 'keep'),
    ),
    tags: {},
  },
  {
    seed: stashStop(
      'a stash conflict beside a path outside a cone',
      afterNarrowing(['set', '--cone', 'other']),
    ),
    tags: { 's/p': 'S' },
  },
  {
    seed: stashStop(
      'a stash conflict beside a path outside a non-cone pattern',
      afterNarrowing(['set', '--no-cone', '/keep']),
    ),
    tags: { 's/p': 'S' },
  },
  {
    seed: stashStop('a stash conflict over a path flagged by hand inside a cone', (dir) => {
      conflictStash(dir, { 'other/o': 'o\n' });
      git(dir, 'sparse-checkout', 'set', '--cone', 'other');
      flagThenRemove('p')(dir);
    }),
    tags: { p: 'H' },
  },
  {
    seed: stashStop(
      'a stash conflict over a path flagged by hand inside a non-cone pattern',
      (dir) => {
        conflictStash(dir);
        git(dir, 'sparse-checkout', 'set', '--no-cone', '/keep', '/p');
        flagThenRemove('p')(dir);
      },
    ),
    tags: { p: 'H' },
  },
  {
    seed: stashStop('a stash conflict over a flagged path with an edit', conflictStash, (dir) => {
      flagP(dir);
      put(dir, 'p', 'local\n');
    }),
    expected: stashRefused(['p']),
    tags: { p: 'S' },
  },
  {
    seed: flaggedStashStop('a stash conflict over a flagged absent assumed path', (dir) => {
      assumeThenFlag(dir);
      drop(dir, 'p');
    }),
    holds: { p: PLAIN_Y },
    tags: { p: 'S' },
  },
  {
    seed: stashStop(
      'a stash conflict over a flagged clean assumed path',
      conflictStash,
      assumeThenFlag,
    ),
    holds: { p: PLAIN_Y },
    tags: { p: 'S' },
  },
];

const STASH_STOP_ROWS: ReadonlyArray<Row> = STASH_STOP_CELLS.flatMap((cell) =>
  STASH.map((consumer) => ({
    seed: cell.seed,
    consumer,
    expected: cell.expected ?? CONFLICT,
    setAside: [],
    holds: () => cell.holds ?? {},
    tags: cell.tags,
  })),
);

/* ---- the replayed stops ---- */

const trackRemote = (dir: string, branch: string, upstream: string): void => {
  git(dir, 'config', 'remote.origin.url', PULLED_URL);
  git(dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(dir, 'config', `branch.${branch}.remote`, 'origin');
  git(dir, 'config', `branch.${branch}.merge`, `refs/heads/${upstream}`);
  git(dir, 'clone', '-q', '--bare', '.', path.join('.git', PULLED));
};

const startAtBase = (dir: string): void => {
  startRepository(dir);
  put(dir, 'keep', 'k\n');
  put(dir, 'p', 'x\n');
  commitAll(dir, 'base');
};

const branchWith = (dir: string, name: string, files: Readonly<Record<string, string>>): void => {
  git(dir, 'checkout', '-q', '-b', name);
  for (const [file, text] of Object.entries(files)) put(dir, file, text);
  commitAll(dir, name);
};

const SIDE_FILES = { keep: 'k side\n', p: 'y\n' };

/** `side` changes `keep` and `p`; main changes `keep`; `p` is flagged and removed. */
const sideAgainstMain = (dir: string): void => {
  startAtBase(dir);
  branchWith(dir, 'side', SIDE_FILES);
  git(dir, 'checkout', '-q', 'main');
  put(dir, 'keep', 'k main\n');
  commitAll(dir, 'main');
  flagThenRemove('p')(dir);
};

/** `topic` changes `keep` and `p`, main changes `keep`, and topic is checked out. */
const topicAgainstMain = (dir: string, remote = false): void => {
  startAtBase(dir);
  branchWith(dir, 'topic', { keep: 'k t\n', p: 'y\n' });
  git(dir, 'checkout', '-q', 'main');
  put(dir, 'keep', 'k main\n');
  commitAll(dir, 'main');
  git(dir, 'checkout', '-q', 'topic');
  if (remote) trackRemote(dir, 'topic', 'main');
  flagThenRemove('p')(dir);
};

const mergedTopic = (dir: string): void => {
  startAtBase(dir);
  branchWith(dir, 'side', SIDE_FILES);
  git(dir, 'checkout', '-q', 'main');
  branchWith(dir, 'topic', { q: 'q\n' });
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'side');
  git(dir, 'checkout', '-q', 'main');
  put(dir, 'keep', 'k main\n');
  commitAll(dir, 'main');
  git(dir, 'checkout', '-q', 'topic');
  flagThenRemove('p')(dir);
};

const virtualBase = (dir: string): void => {
  startAtBase(dir);
  branchWith(dir, 'side', { s: 's1\n' });
  git(dir, 'checkout', '-q', 'main');
  put(dir, 'm', 'm1\n');
  commitAll(dir, 'm');
  git(dir, 'checkout', '-q', 'side');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--no-edit', 'side^1');
  git(dir, 'checkout', '-q', 'side');
  put(dir, 'keep', 'k side\n');
  put(dir, 'p', 'y\n');
  commitAll(dir, 'side');
  git(dir, 'checkout', '-q', 'main');
  put(dir, 'keep', 'k main\n');
  commitAll(dir, 'main');
  flagThenRemove('p')(dir);
};

const reverting = (dir: string): void => {
  startAtBase(dir);
  put(dir, 'keep', 'k2\n');
  put(dir, 'p', 'y\n');
  commitAll(dir, 'c');
  put(dir, 'keep', 'k3\n');
  commitAll(dir, 'd');
  flagThenRemove('p')(dir);
};

const kindOnly = (result: Promise<{ readonly kind: string }>): Promise<Outcome> =>
  result.then(({ kind }) => ({ kind }));

const REPLAYS = {
  cherryPick: {
    command: 'cherry-pick',
    git: ['cherry-pick', 'side'],
    run: (repo) => kindOnly(repo.cherryPick.run({ commits: ['side'] })),
  },
  revert: {
    command: 'revert',
    git: ['revert', '--no-edit', 'HEAD~1'],
    run: (repo) => kindOnly(repo.revert.run({ commits: ['HEAD~1'] })),
  },
  rebase: {
    command: 'rebase',
    git: ['rebase', 'main'],
    run: (repo) => kindOnly(repo.rebase.run({ upstream: 'main' })),
  },
  rebaseMerges: {
    command: 'rebase -r',
    git: ['rebase', '-r', 'main'],
    run: (repo) => kindOnly(repo.rebase.run({ upstream: 'main', rebaseMerges: true })),
  },
  pullRebase: {
    ...PULL,
    command: 'pull --rebase',
    git: [...PULL_GIT, '--rebase'],
    run: (repo) => repo.pull({ rebase: true }).then((r) => ({ kind: integrated(r).kind })),
  },
  merge: {
    command: 'merge',
    git: ['merge', '--no-edit', 'side'],
    run: (repo) => kindOnly(repo.merge.run({ rev: 'side' })),
  },
  pullMerge: {
    ...PULL,
    command: 'pull --no-rebase',
    git: [...PULL_GIT, '--no-rebase', '--no-edit'],
    run: (repo) => repo.pull({ rebase: false }).then((r) => ({ kind: integrated(r).kind })),
  },
} satisfies Record<string, SkippedConsumer>;

const withRemote =
  (build: (dir: string) => void, branch: string, upstream: string) =>
  (dir: string): void => {
    build(dir);
    trackRemote(dir, branch, upstream);
  };

type ReplayCase = readonly [label: string, build: (dir: string) => void, SkippedConsumer, string];

const REPLAY_CASES: ReadonlyArray<ReplayCase> = [
  ['a cherry-pick over a flagged absent path', sideAgainstMain, REPLAYS.cherryPick, 'plain y\n'],
  ['a revert over a flagged absent path', reverting, REPLAYS.revert, 'plain x\n'],
  ['a rebase over a flagged absent path', topicAgainstMain, REPLAYS.rebase, PLAIN_Y],
  ['a rebase merging over a flagged absent path', topicAgainstMain, REPLAYS.rebaseMerges, PLAIN_Y],
  [
    'a rebase merging at a merge over a flagged absent path',
    mergedTopic,
    REPLAYS.rebaseMerges,
    PLAIN_Y,
  ],
  [
    'a pull rebasing over a flagged absent path',
    (dir) => topicAgainstMain(dir, true),
    REPLAYS.pullRebase,
    PLAIN_Y,
  ],
  ['a merge over a flagged absent path', sideAgainstMain, REPLAYS.merge, PLAIN_Y],
  ['a merge over a virtual base and a flagged absent path', virtualBase, REPLAYS.merge, PLAIN_Y],
  [
    'a pull merging over a flagged absent path',
    withRemote(sideAgainstMain, 'main', 'side'),
    REPLAYS.pullMerge,
    PLAIN_Y,
  ],
];

const REPLAY_ROWS: ReadonlyArray<Row> = REPLAY_CASES.map(([label, build, consumer, held]) => ({
  seed: { label, build },
  consumer,
  expected: CONFLICT,
  setAside: [],
  holds: () => ({ p: held }),
  tags: { p: 'S' },
}));

/* ---- the autostash applies that stop ---- */

/** `u` changes `keep`, so the autostash of a local `keep` edit stops; `p` is staged, flagged and removed. */
const autostashStop =
  (conflicted: boolean, shape: Pick<Shape, 'stop' | 'resolved'> = {}, remote = false) =>
  (dir: string): void => {
    startRepository(dir);
    put(dir, 'keep', 'k\n');
    put(dir, 'p', 'x\n');
    put(dir, 'c', 'c\n');
    commitAll(dir, 'base');
    git(dir, 'checkout', '-q', '-b', 'u');
    put(dir, 'keep', 'k u\n');
    if (conflicted) put(dir, 'c', 'theirs\n');
    commitAll(dir, 'theirs');
    git(dir, 'checkout', '-q', 'main');
    put(dir, conflicted ? 'c' : 'o', conflicted ? 'ours\n' : 'o\n');
    commitAll(dir, 'ours');
    if (remote) trackRemote(dir, 'main', 'u');
    put(dir, 'p', 'y\n');
    git(dir, 'add', 'p');
    flagThenRemove('p')(dir);
    put(dir, 'keep', 'k local\n');
    stopAt(dir, { name: 'stop', history: 'conflicted', ...shape });
  };

const droppedAfterStop = (dir: string): void => drop(dir, 'p');

const autostashStopRow = (
  label: string,
  build: (dir: string) => void,
  consumer: SkippedConsumer,
  kind: string,
  stopped: boolean,
): Row => ({
  seed: { label, build, ...(stopped ? { afterCopy: droppedAfterStop } : {}) },
  consumer,
  expected: [0, kind],
  setAside: [],
  tags: { p: 'S' },
});

const AUTOSTASH_STOP_ROWS: ReadonlyArray<Row> = [
  autostashStopRow(
    'an autostash apply that stops after a merge',
    autostashStop(false),
    CONSUMERS.merge,
    'merge',
    false,
  ),
  autostashStopRow(
    'an autostash apply that stops after a rebase',
    autostashStop(false),
    CONSUMERS.rebase,
    'rebased',
    false,
  ),
  autostashStopRow(
    'an autostash apply that stops after an interactive rebase',
    autostashStop(false),
    CONSUMERS.interactive,
    'rebased',
    false,
  ),
  autostashStopRow(
    'an autostash apply that stops after a pull merging',
    autostashStop(false, {}, true),
    CONSUMERS.pullMerging,
    'merge',
    false,
  ),
  autostashStopRow(
    'an autostash apply that stops after a pull rebasing',
    autostashStop(false, {}, true),
    CONSUMERS.pullRebasing,
    'rebased',
    false,
  ),
  autostashStopRow(
    'an autostash apply that stops after a rebase continue',
    autostashStop(true, { stop: 'rebase', resolved: true }),
    CONSUMERS.rebaseContinue,
    'rebased',
    true,
  ),
  autostashStopRow(
    'an autostash apply that stops after a rebase skip',
    autostashStop(true, { stop: 'rebase' }),
    CONSUMERS.rebaseSkip,
    'rebased',
    true,
  ),
  autostashStopRow(
    'an autostash apply that stops after a commit',
    autostashStop(true, { stop: 'merge', resolved: true }),
    CONSUMERS.commit,
    'committed',
    true,
  ),
  autostashStopRow(
    'an autostash apply that stops after a merge continue',
    autostashStop(true, { stop: 'merge', resolved: true }),
    CONSUMERS.mergeContinue,
    'committed',
    true,
  ),
];

const ROWS: ReadonlyArray<Row> = [
  ...MATRIX_ROWS,
  ...AUTOSTASH_ROWS,
  ...SIDE_COPY_ROWS,
  ...INDEXED_ROWS,
  ...STASH_STOP_ROWS,
  ...REPLAY_ROWS,
  ...AUTOSTASH_STOP_ROWS,
].filter((row) => POSIX || row.seed.posixOnly !== true);

/* ---- the runner ---- */

const refusalOf = (error: unknown): Readonly<Record<string, unknown>> => {
  if (error instanceof TsgitError) return error.data;
  throw error;
};

/** tsgit under the clock git's environment pins, so the commits both write carry one date. */
const runOurs = async (
  dir: string,
  consumer: SkippedConsumer,
): Promise<{
  readonly outcome: string | Readonly<Record<string, unknown>>;
  readonly movedAside: Outcome['movedAside'];
}> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ ...consumer.open?.(dir), cwd: dir });
  try {
    return await consumer.run(repo, dir).then(
      ({ kind, movedAside }) => ({ outcome: kind, movedAside }),
      (error: unknown) => ({ outcome: refusalOf(error), movedAside: undefined }),
    );
  } finally {
    await repo.dispose();
    vi.useRealTimers();
  }
};

/** A pulled merge message names the remote each tool reaches its own way, so the head is compared by what it records. */
const headWithoutMessage = (dir: string): string =>
  git(dir, 'cat-file', '-p', 'HEAD').split('\n\n')[0] ?? '';

const stateOf = (consumer: SkippedConsumer, dir: string) => ({
  ...(consumer.pulled === true
    ? { ...pullState(dir), head: headWithoutMessage(dir) }
    : stopState(dir)),
  tags: git(dir, 'ls-files', '-s', '-v'),
});

const plantedIn = (dir: string): ReadonlySet<string> => new Set(Object.keys(stopState(dir).files));

const attributesDisagree = (dir: string): void => {
  const at = path.join(dir, '.gitattributes');
  const held = existsSync(at) ? readFileSync(at, 'utf8') : undefined;
  expect(held).not.toBe(git(dir, 'show', ':.gitattributes'));
};

const prepared = async (pair: PeerPair, row: Row): Promise<void> => {
  row.seed.build(pair.peer);
  await cp(pair.peer, pair.ours, { recursive: true, verbatimSymlinks: true });
  for (const dir of [pair.peer, pair.ours]) {
    await settleNonRacy(dir);
    row.seed.afterCopy?.(dir);
    if (row.seed.disagrees === true) attributesDisagree(dir);
  }
};

const runRow = async (pair: PeerPair, row: Row) => {
  await prepared(pair, row);
  const plantedPeer = plantedIn(pair.peer);
  const plantedOurs = plantedIn(pair.ours);
  const theirs = tryRunGitWithExit(['-C', pair.peer, ...NO_EDITOR, ...row.consumer.git], {
    env: MERGE_ENV,
  });
  const { outcome, movedAside } = await runOurs(pair.ours, row.consumer);
  const peerState = stateOf(row.consumer, pair.peer);
  const oursState = stateOf(row.consumer, pair.ours);
  return {
    exitCode: theirs.exitCode,
    outcome,
    warnings: warningsOf(theirs.stdout),
    reported: reportedOf(movedAside),
    reportedNothing: movedAside === undefined,
    peer: { named: withSideCopiesNamed(peerState.files, plantedPeer), state: peerState },
    ours: { named: withSideCopiesNamed(oursState.files, plantedOurs), state: oursState },
  };
};

const WARNING =
  /WARNING: Untracked file in way of tracked file! {2}Renaming\n {12}(.+) -> (.+)\n {9}to make room\.\n/g;

/** git's warnings, in its order, with both names' random characters normalised. */
const warningsOf = (stdout: string) =>
  [...stdout.matchAll(WARNING)].map(([, path, to]) => ({
    path,
    to: to?.replace(SIDE_COPY, NAMED),
  }));

const reportedOf = (movedAside: Outcome['movedAside']) =>
  (movedAside ?? []).map(({ path, to }) => ({ path, to: to.replace(SIDE_COPY, NAMED) }));

const tagOf = (dir: string, name: string): string | undefined => {
  const line = git(dir, 'ls-files', '-s', '-v')
    .split('\n')
    .find((held) => held.endsWith(`\t${name}`) && held.includes(' 0\t'));
  return line?.slice(0, 1);
};

describe.skipIf(!GIT_AVAILABLE)(
  'a skipped change checked out by stash apply and by autostash interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (row: Row) => {
      const pair = await makePeerPair('skipped-changes');
      pairs.push(pair);
      return { pair, ...(await runRow(pair, row)) };
    };

    describe.each(ROWS.map((row) => [row.seed.label, row.consumer.command, row] as const))(
      'Given %s, with %s',
      (_seed, _command, row) => {
        describe('When both tools run the command', () => {
          it('Then the side copies, the files, the bits and the outcome match git', async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(row);

            // Assert
            expect(result.peer.named.strays).toEqual([]);
            expect(result.ours.named.strays).toEqual([]);
            expect(result.peer.named.setAside).toEqual(row.setAside);
            expect(result.ours.named.setAside).toEqual(row.setAside);
            expect([result.exitCode, result.outcome]).toMatchObject(row.expected);
            expect({ ...result.ours.state, files: result.ours.named.files }).toEqual({
              ...result.peer.state,
              files: result.peer.named.files,
            });
            if (row.consumer.reportsMovedAside === true) {
              expect(result.reported).toEqual(result.warnings);
              expect(result.warnings.map(({ path }) => path)).toEqual(row.setAside);
              expect(result.reportedNothing).toBe(row.setAside.length === 0);
            }
            const held = row.holds?.(result.pair.peer) ?? {};
            for (const [name, onDisk] of Object.entries(held)) {
              expect(result.ours.named.files[name]).toBe(onDisk);
            }
            for (const [name, tag] of Object.entries(row.tags ?? {})) {
              expect(tagOf(result.pair.ours, name)).toBe(tag);
            }
          });
        });
      },
    );
  },
);
