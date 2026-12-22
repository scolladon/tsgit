/**
 * Cross-tool interop — the index entry a sparse-checkout verb flags out and the directories it
 * leaves. git sets the skip-worktree bit on the entry it holds, so every other bit and the stat
 * data stay; the rows read the raw flags and the stat columns through git on both results.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a sparse-checkout verb keeps the other bits and the stat data of an entry it flags out, as git does
 *   interopSurface: sparseCheckout
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  makePeerPair,
  type PeerPair,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { IDENTITY_CONFIG } from './merge-twin-fixtures.js';
import { PULLS, pullState, type RenameRow, runBoth } from './rename-twin-fixtures.js';
import { settleNonRacy } from './skip-worktree-uptodate-fixtures.js';
import {
  COMMANDS,
  createSeedCache,
  flagOutState,
  gitReport,
  LEAVING,
  LEAVING_DEEP,
  onThisPlatform,
  rawBits,
  rowsOn,
  rowsWith,
  type SeedCache,
  type StateName,
  sparseReport,
  type TwinRow,
} from './sparse-checkout-twin-fixtures.js';
import { EPOCH, MERGE_ENV } from './virtual-base-fixtures.js';

const ENTERING_DISABLE_ROWS = rowsOn(
  [
    [COMMANDS.disable, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.disable, 'deepNonConeNarrowAssumeUnchanged'],
  ],
  ['untrackedSameBytes', 'fresh', 'untrackedOtherBytes', 'blockedByFile'],
  'settled',
).filter(onThisPlatform);

const LEAVING_FLAG_ROWS = rowsOn(
  LEAVING_DEEP,
  [
    'assumeUnchangedFresh',
    'assumeUnchangedTouched',
    'assumeUnchangedModified',
    'assumeUnchangedForged',
    'intentToAdd',
    'intentToAddDeleted',
    'assumeUnchangedStaying',
    'assumeUnchangedStayingModified',
    'intentToAddStaying',
  ],
  'settled',
).filter(onThisPlatform);

const ABSENT_FLAG_ROWS = [
  ...rowsOn(LEAVING, ['deleted', 'assumeUnchangedDeleted'], 'settled'),
  ...rowsOn(LEAVING_DEEP, ['deepDeleted'], 'settled'),
].filter(onThisPlatform);

const ENTERING_FLAG_ROWS = rowsOn(
  [
    [COMMANDS.addCone, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.setWide, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.reapplyWide, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.addNonCone, 'deepNonConeNarrowAssumeUnchanged'],
    [COMMANDS.setWideNonCone, 'deepNonConeNarrowAssumeUnchanged'],
    [COMMANDS.reapplyWideNonCone, 'deepNonConeNarrowAssumeUnchanged'],
  ],
  ['untrackedSameBytes', 'fresh', 'untrackedOtherBytes', 'blockedByFile'],
  'settled',
).filter(onThisPlatform);

const LEAVING_OTHER_STATES: ReadonlyArray<ReadonlyArray<StateName>> = [
  ['skipWorktreeAbsent'],
  ['fresh', 'untrackedOther'],
  ['fresh', 'ignoredFile'],
  ['fresh', 'ignoredDirectory'],
  ['fresh', 'emptySubdirectory'],
  ['fresh', 'nestedRepository'],
  ['fresh', 'ignoredNestedRepository'],
  ['deleted', 'ignoredFile'],
  ['skipWorktreeAbsent', 'ignoredFile'],
  ['skipWorktreeAbsent', 'ignoredDirectory'],
  ['skipWorktreeAbsent', 'untrackedOther'],
  ['skipWorktreeAbsent', 'emptySubdirectory'],
  ['skipWorktreeAbsent', 'nestedRepository'],
  ['skipWorktreeAbsent', 'ignoredNestedRepository'],
  ['rootEmpty'],
  ['skipWorktreeAbsent', 'ignoredFile', 'unmerged'],
];

const LEAVING_DEEP_STATES: ReadonlyArray<ReadonlyArray<StateName>> = [
  ['deepSkipWorktreeAbsent'],
  ['fresh', 'deepIgnored'],
  ['deepSkipWorktreeAbsent', 'deepIgnored'],
];

const NARROW_VERBS = [
  COMMANDS.addCone,
  COMMANDS.setCone,
  COMMANDS.reapplyCone,
  COMMANDS.setWide,
].map((command) => [command, 'deepNarrow'] as const);

const DEEP_NARROW_STATES: ReadonlyArray<ReadonlyArray<StateName>> = [
  ['deepEmpty'],
  ['deepIgnored'],
  ['deepIgnoredDirectory'],
  ['deepIgnoredNested'],
  ['deepUntracked'],
];

const NON_CONE_VERBS = [
  [COMMANDS.setNonCone, 'full'],
  [COMMANDS.reapplyNonCone, 'nonConeWide'],
] as const;

const CONE_IGNORE_ROWS = rowsWith(
  [
    [COMMANDS.setCone, 'full'],
    [COMMANDS.reapplyCone, 'wide'],
  ],
  [['trackedIgnore']],
  'settled',
).filter(onThisPlatform);

const CLEANUP_ROWS = [
  ...CONE_IGNORE_ROWS,
  ...rowsWith(LEAVING, LEAVING_OTHER_STATES, 'settled'),
  ...rowsWith(LEAVING_DEEP, LEAVING_DEEP_STATES, 'settled'),
  ...rowsWith(NARROW_VERBS, DEEP_NARROW_STATES, 'settled'),
  ...rowsWith(NON_CONE_VERBS, [['trackedIgnore']], 'settled'),
  ...rowsWith(LEAVING, [['fresh', 'untrackedLink']], 'settled', true),
].filter(onThisPlatform);

// git also removes the directory a linked top-level candidate points at where the system's rmdir
// follows a trailing slash through a link (macOS), so the rows that pin it run on Linux only.
const LINKED_TOP_ROWS =
  process.platform === 'linux' ? rowsWith(LEAVING, [['linkedOther']], 'settled', true) : [];

const LINKED_ROWS = [
  ...LINKED_TOP_ROWS,
  ...rowsWith([[COMMANDS.setUnderLink, 'deepFull']], [['linkedParent']], 'settled', true),
  ...rowsWith([[COMMANDS.setCone, 'full']], [['linkedDangling']], 'settled', true),
  ...rowsWith([[COMMANDS.setCone, 'full']], [['linkedFile']], 'settled', true),
].filter(onThisPlatform);

const EXPECTED_LEAVING_STATES: ReadonlyArray<StateName> = [
  'expectClean',
  'expectDrifted',
  'expectModified',
  'expectUntracked',
];

const EXPECTED_FLAGGED_ROWS = [
  ...rowsOn(LEAVING, EXPECTED_LEAVING_STATES, 'settled'),
  ...rowsOn(
    [
      [COMMANDS.addCone, 'narrow'],
      [COMMANDS.disable, 'narrow'],
      [COMMANDS.setWide, 'narrow'],
      [COMMANDS.reapplyCone, 'narrow'],
      [COMMANDS.addNonCone, 'nonConeNarrow'],
      [COMMANDS.disable, 'nonConeNarrow'],
      [COMMANDS.setWideNonCone, 'nonConeNarrow'],
      [COMMANDS.reapplyNonCone, 'nonConeNarrow'],
    ],
    ['expectNarrowedClean', 'expectNarrowedModified'],
    'settled',
  ),
].filter(onThisPlatform);

const LOST_BYTES_ROWS = [
  ...rowsOn([[COMMANDS.setCone, 'full']], ['expectModified'], 'settled'),
  ...rowsOn([[COMMANDS.reapplyCone, 'wide']], ['expectModified'], 'settled'),
  ...rowsOn([[COMMANDS.reapplyCone, 'narrow']], ['expectNarrowedModified'], 'settled'),
].filter(onThisPlatform);

const KEPT_DIRECTORY_ROWS = rowsOn(
  [
    [COMMANDS.setCone, 'full'],
    [COMMANDS.reapplyCone, 'wide'],
  ],
  ['expectUntracked'],
  'settled',
).filter(onThisPlatform);

const DIRECTORY_AT_FLAGGED_ROWS = [
  ...rowsOn(
    [
      [COMMANDS.setCone, 'full'],
      [COMMANDS.reapplyCone, 'wide'],
    ],
    ['expectDirectoryAt'],
    'settled',
  ),
  ...rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedDirectoryAt'], 'settled'),
].filter(onThisPlatform);

const MODIFIED_BYTES = 'mod\n';

const holdsObject = (repo: string, id: string): boolean =>
  tryRunGitWithExit(['-C', repo, 'cat-file', '-e', id]).exitCode === 0;

const idOfBytes = (repo: string, bytes: string): string =>
  tryRunGitWithExit(['-C', repo, 'hash-object', '--stdin'], { input: bytes }).stdout.trim();

interface HandFlaggedRow {
  readonly row: TwinRow;
  /** Bytes the verb deletes with no object holding them, in both tools. */
  readonly lostBytes?: string;
}

const handFlagged = (
  rows: ReadonlyArray<TwinRow>,
  lostBytes?: string,
): ReadonlyArray<HandFlaggedRow> =>
  rows.map((row) => (lostBytes === undefined ? { row } : { row, lostBytes }));

const HAND_FLAGGED_ROWS: ReadonlyArray<HandFlaggedRow> = [
  ...handFlagged(rowsOn([[COMMANDS.setCone, 'full']], ['handFlagged'], 'settled')),
  ...handFlagged(rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedForged'], 'settled'), 'O2\n'),
  ...handFlagged(
    rowsOn(
      [
        [COMMANDS.setCone, 'full'],
        [COMMANDS.setNonCone, 'full'],
      ],
      ['handFlaggedInside'],
      'settled',
    ),
  ),
  ...handFlagged(
    rowsOn(
      [[COMMANDS.setNonCone, 'full']],
      [
        'handFlagged',
        'handFlaggedTouched',
        'handFlaggedRewritten',
        'handFlaggedModified',
        'handFlaggedForged',
      ],
      'settled',
    ),
  ),
  ...handFlagged(
    rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedTouched', 'handFlaggedRewritten'], 'settled'),
  ),
  ...handFlagged(
    rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedModified'], 'settled'),
    'modified\n',
  ),
  ...handFlagged(
    rowsOn(
      [
        [COMMANDS.setCone, 'wide'],
        [COMMANDS.setNonCone, 'nonConeWide'],
      ],
      ['handFlagged', 'handFlaggedModified'],
      'settled',
    ),
  ),
].filter(({ row }) => onThisPlatform(row));

const HAND_FLAGGED_LOST_ROWS = HAND_FLAGGED_ROWS.flatMap(({ row, lostBytes }) =>
  lostBytes === undefined ? [] : [{ row, lostBytes }],
);

const WRITER_ROW: TwinRow = {
  label: 'writers, assume-unchanged and edited, reset --mixed',
  seed: 'writers',
  baseline: 'settled',
  states: ['assumeUnchangedFresh', 'keepEdited'],
  command: COMMANDS.resetMixed,
  posixOnly: false,
};

const WRITER_GUARD_ROWS: ReadonlyArray<TwinRow> = [WRITER_ROW].filter(onThisPlatform);

describe.skipIf(!GIT_AVAILABLE)('sparse-checkout flag-out interop', { timeout: 60_000 }, () => {
  let cache: SeedCache;

  beforeAll(async () => {
    cache = await createSeedCache('tsgit-sparse-flag-out-');
  });

  afterAll(async () => {
    await cache.dispose();
  });

  describe.each([
    ...LEAVING_FLAG_ROWS,
    ...ABSENT_FLAG_ROWS,
    ...ENTERING_FLAG_ROWS,
    ...ENTERING_DISABLE_ROWS,
    ...CLEANUP_ROWS,
    ...LINKED_ROWS,
    ...EXPECTED_FLAGGED_ROWS,
  ])('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then the report, the raw flags and the stat columns match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(sparseReport(result.tsgit)).toEqual(gitReport(result.git.stderr));
        expect(await flagOutState(result.tsgitRepo)).toEqual(await flagOutState(result.gitRepo));
      });
    });
  });

  describe.each(LOST_BYTES_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then both remove the directory and no object holds the modified bytes', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(existsSync(join(result.gitRepo, 'other'))).toBe(false);
        expect(existsSync(join(result.tsgitRepo, 'other'))).toBe(false);
        const id = idOfBytes(result.gitRepo, MODIFIED_BYTES);
        expect(holdsObject(result.gitRepo, id)).toBe(false);
        expect(holdsObject(result.tsgitRepo, id)).toBe(false);
      });
    });
  });

  describe.each(CONE_IGNORE_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then both remove the directory with its ignored file and report no directory kept', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(existsSync(join(result.gitRepo, 'other'))).toBe(false);
        expect(existsSync(join(result.tsgitRepo, 'other'))).toBe(false);
        expect(sparseReport(result.tsgit)).not.toHaveProperty('untrackedDirectories');
      });
    });
  });

  describe.each(KEPT_DIRECTORY_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then both keep the directory and report it', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(existsSync(join(result.gitRepo, 'other', 'u'))).toBe(true);
        expect(existsSync(join(result.tsgitRepo, 'other', 'u'))).toBe(true);
        expect(sparseReport(result.tsgit).untrackedDirectories).toEqual(['other']);
      });
    });
  });

  describe.each(DIRECTORY_AT_FLAGGED_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then both keep the untracked file, report the directory and match git flags', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(existsSync(join(result.gitRepo, 'other', 'o2', 'u'))).toBe(true);
        expect(existsSync(join(result.tsgitRepo, 'other', 'o2', 'u'))).toBe(true);
        expect(sparseReport(result.tsgit)).toEqual(gitReport(result.git.stderr));
        expect(await flagOutState(result.tsgitRepo)).toEqual(await flagOutState(result.gitRepo));
      });
    });
  });

  describe.each(WRITER_GUARD_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then the raw flags and the stat columns match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(await flagOutState(result.tsgitRepo)).toEqual(await flagOutState(result.gitRepo));
      });
    });
  });

  describe.each(HAND_FLAGGED_ROWS)('Given $row.label', ({ row }) => {
    describe('When both tools run the verb over the hand-set bit', () => {
      it('Then the work tree, the index, the stored bits and the report match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(sparseReport(result.tsgit)).toEqual(gitReport(result.git.stderr));
        expect(await flagOutState(result.tsgitRepo)).toEqual(await flagOutState(result.gitRepo));
        expect(rawBits(result.tsgitRepo)).toEqual(rawBits(result.gitRepo));
      });
    });
  });

  describe.each(HAND_FLAGGED_LOST_ROWS)('Given $row.label', ({ row, lostBytes }) => {
    describe('When both tools run the verb over the forged file', () => {
      it('Then no object holds the deleted bytes in either tool', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        const id = idOfBytes(result.gitRepo, lostBytes);
        expect(holdsObject(result.gitRepo, id)).toBe(false);
        expect(holdsObject(result.tsgitRepo, id)).toBe(false);
      });
    });
  });
});

/* ---- the checkout family: an unchanged path a writer flags out ---- */

interface WriterRow {
  readonly command: string;
  /** Each git invocation, in order; the verdict is the last one's. */
  readonly git: ReadonlyArray<ReadonlyArray<string>>;
  readonly run: (repo: Repository) => Promise<string>;
  readonly expected: readonly [exitCode: number, outcome: string];
  /** The `ls-files -v` tag git leaves at other/o2: `s` keeps the entry, `S` is a fresh one. */
  readonly tag: 's' | 'S';
  /** Both work trees change `keep` before the run. */
  readonly dirty?: boolean;
}

const stashThen = (second: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => [
  ['stash', 'push', '-q'],
  second,
];

const WRITER_ROWS: ReadonlyArray<WriterRow> = [
  {
    command: 'checkout',
    git: [['checkout', '-q', 'ff']],
    run: (repo) => repo.checkout({ rev: 'ff' }).then(() => 'switched'),
    expected: [0, 'switched'],
    tag: 's',
  },
  {
    command: 'reset --hard',
    git: [['reset', '-q', '--hard', 'HEAD']],
    run: (repo) => repo.reset({ mode: 'hard', rev: 'HEAD' }).then(({ mode }) => mode),
    expected: [0, 'hard'],
    tag: 's',
  },
  {
    command: 'a fast-forward merge',
    git: [['merge', '-q', 'ff']],
    run: (repo) => repo.merge.run({ rev: 'ff' }).then(({ kind }) => kind),
    expected: [0, 'fast-forward'],
    tag: 's',
  },
  {
    command: 'stash push',
    git: [['stash', 'push', '-q']],
    run: (repo) => repo.stash.push({}).then(({ kind }) => kind),
    expected: [0, 'saved'],
    tag: 's',
    dirty: true,
  },
  {
    command: 'stash apply',
    git: stashThen(['stash', 'apply', '-q']),
    run: async (repo) => {
      await repo.stash.push({});
      return repo.stash.apply({}).then(({ kind }) => kind);
    },
    expected: [0, 'applied'],
    tag: 's',
    dirty: true,
  },
  {
    command: 'stash pop',
    git: stashThen(['stash', 'pop', '-q']),
    run: async (repo) => {
      await repo.stash.push({});
      return repo.stash.pop({}).then(({ kind }) => kind);
    },
    expected: [0, 'applied'],
    tag: 's',
    dirty: true,
  },
  {
    command: 'rebase',
    git: [['rebase', '-q', 'ff']],
    run: (repo) => repo.rebase.run({ upstream: 'ff' }).then(({ kind }) => kind),
    expected: [0, 'rebased'],
    tag: 's',
  },
  {
    command: 'a clean cherry-pick',
    git: [['cherry-pick', 'ff']],
    run: (repo) => repo.cherryPick.run({ commits: ['ff'] }).then(({ kind }) => kind),
    expected: [0, 'picked'],
    tag: 's',
  },
  {
    command: 'revert',
    git: [['revert', '--no-edit', 'HEAD']],
    run: (repo) => repo.revert.run({ commits: ['HEAD'] }).then(({ kind }) => kind),
    expected: [0, 'reverted'],
    tag: 's',
  },
  {
    command: 'a merge that stops on a conflict',
    git: [['merge', 'cf']],
    run: (repo) => repo.merge.run({ rev: 'cf' }).then(({ kind }) => kind),
    expected: [1, 'conflict'],
    tag: 's',
  },
  {
    command: 'a cherry-pick that stops on a conflict',
    git: [['cherry-pick', 'cf']],
    run: (repo) => repo.cherryPick.run({ commits: ['cf'] }).then(({ kind }) => kind),
    expected: [1, 'conflict'],
    tag: 's',
  },
  {
    command: 'checkout of a branch that changes the path',
    git: [['checkout', '-q', 'ffo']],
    run: (repo) => repo.checkout({ rev: 'ffo' }).then(() => 'switched'),
    expected: [0, 'switched'],
    tag: 'S',
  },
  {
    command: 'reset --hard to a commit that changes the path',
    git: [['reset', '-q', '--hard', 'ffo']],
    run: (repo) => repo.reset({ mode: 'hard', rev: 'ffo' }).then(({ mode }) => mode),
    expected: [0, 'hard'],
    tag: 'S',
  },
];

const FLAGGED_FILE = 'other/o2';
const NO_EDITOR = ['-c', 'core.editor=true', '-c', 'sequence.editor=true'];
const PATTERNS = '/*\n!/*/\n/dir/\n';

const writeIn = (dir: string, name: string, text: string): void => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
};

const buildLSeed = (dir: string): void => {
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of IDENTITY_CONFIG) git(dir, 'config', key, value);
  const commit = (message: string): void => {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
  };
  const onBranch = (name: string, from: string, files: Readonly<Record<string, string>>): void => {
    git(dir, 'checkout', '-q', ...(from === '' ? [name] : ['-b', name]));
    for (const [file, text] of Object.entries(files)) writeIn(dir, file, text);
    commit(name);
    git(dir, 'checkout', '-q', 'main');
  };
  writeIn(dir, 'keep', 'k\n');
  writeIn(dir, 'dir/d', 'd\n');
  writeIn(dir, FLAGGED_FILE, 'o2\n');
  commit('base');
  git(dir, 'branch', 'cf');
  writeIn(dir, 'keep', 'm\n');
  commit('m');
  onBranch('ff', 'main', { 'dir/d': 'd2\n' });
  onBranch('cf', '', { keep: 'c\n' });
  onBranch('ffo', 'main', { [FLAGGED_FILE]: 'o3\n' });
};

const flagOutPatterns = (dir: string): void => {
  git(dir, 'update-index', '--assume-unchanged', FLAGGED_FILE);
  git(dir, 'config', 'core.sparseCheckout', 'true');
  git(dir, 'config', 'core.sparseCheckoutCone', 'true');
  writeIn(dir, '.git/info/sparse-checkout', PATTERNS);
};

const refusalData = (error: unknown): string => {
  if (error instanceof TsgitError) return error.data.code;
  throw error;
};

const runTsgitUnderClock = async (dir: string, row: WriterRow): Promise<string> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: dir });
  try {
    return await row.run(repo).catch(refusalData);
  } finally {
    await repo.dispose();
    vi.useRealTimers();
  }
};

const runWriterRow = async (pair: PeerPair, row: WriterRow) => {
  buildLSeed(pair.peer);
  await cp(pair.peer, pair.ours, { recursive: true, verbatimSymlinks: true });
  for (const dir of [pair.peer, pair.ours]) {
    await settleNonRacy(dir);
    flagOutPatterns(dir);
    if (row.dirty === true) writeIn(dir, 'keep', 'e\n');
  }
  const runs = row.git.map((args) =>
    tryRunGitWithExit(['-C', pair.peer, ...NO_EDITOR, '-c', 'merge.conflictStyle=merge', ...args], {
      env: MERGE_ENV,
    }),
  );
  const outcome = await runTsgitUnderClock(pair.ours, row);
  return {
    exitCode: runs.at(-1)?.exitCode,
    outcome,
    peerTag: git(pair.peer, 'ls-files', '-v', FLAGGED_FILE).trim(),
    peer: await flagOutState(pair.peer),
    ours: await flagOutState(pair.ours),
  };
};

/** A pulled merge message names the remote each tool reaches its own way, so the head is compared by what it records. */
const pulledState = (dir: string) => ({
  ...pullState(dir),
  head: git(dir, 'cat-file', '-p', 'HEAD').split('\n\n')[0] ?? '',
});

/** The flag-out state without the commit ids: the pulled merge commit's message differs, so does its id. */
const flagOutWithoutCommits = async (dir: string) => {
  const { head, refs, ...rest } = await flagOutState(dir);
  return rest;
};

const PULL_ROW: RenameRow = {
  title: 'a pull that flags out an unchanged file',
  base: { 'dir/d': 'd\n', 'other/o2': 'o2\n' },
  ours: { keep: 'm\n', 'dir/d': 'd\n', 'other/o2': 'o2\n' },
  theirs: { 'dir/d': 'd2\n', 'other/o2': 'o2\n' },
  who: 'we rename',
  exitCode: 0,
  stages: {},
};

describe.skipIf(!GIT_AVAILABLE)(
  'a checkout-family writer flags out an unchanged path interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (row: WriterRow) => {
      const pair = await makePeerPair('flag-out-writer');
      pairs.push(pair);
      return runWriterRow(pair, row);
    };

    describe.each(WRITER_ROWS)(
      'Given the l seed with other/o2 clean, assume-unchanged and outside the patterns, When $command runs',
      (row) => {
        it("Then the files, the index flags, the stat data and the verdict match git's", async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(row);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual(row.expected);
          expect(result.peerTag).toBe(`${row.tag} ${FLAGGED_FILE}`);
          expect(result.ours).toEqual(result.peer);
        });
      },
    );

    describe('Given the l seed with other/o2 clean, assume-unchanged and outside the patterns, When the pull row runs', () => {
      it("Then the files, the index flags, the stat data and the verdict match git's", async () => {
        // Arrange
        const pair = await makePeerPair('flag-out-pull');
        pairs.push(pair);
        const prepare = (dir: string): void => {
          git(dir, 'update-index', '-q', '--refresh');
          flagOutPatterns(dir);
        };

        // Act
        const result = await runBoth(pair, PULLS[0] as (typeof PULLS)[number], PULL_ROW, prepare);

        // Assert
        expect([result.exitCode, result.outcome]).toEqual([0, 'merge']);
        expect(pulledState(pair.ours)).toEqual(pulledState(pair.peer));
        expect(await flagOutWithoutCommits(pair.ours)).toEqual(
          await flagOutWithoutCommits(pair.peer),
        );
        const tags = git(pair.peer, 'ls-files', '-v', FLAGGED_FILE, 'z/keep');
        expect(tags).toContain(`s ${FLAGGED_FILE}`);
        expect(tags).toContain('S z/keep');
      });
    });
  },
);
