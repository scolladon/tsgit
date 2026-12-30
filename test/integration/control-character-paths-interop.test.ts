/**
 * Cross-tool interop — files whose names hold control characters are listed,
 * staged, removed, moved, stashed, restored and searched as git does it, as are
 * moved and blamed names that hold a backslash.
 *
 * @proves
 *   surface:        status, add, rm, stash, checkout, grep, mv, blame, worktree.remove
 *   bucket:         cross-tool-interop
 *   unique:         a control character other than NUL is an ordinary file-name byte to every command, as it is to git
 *   interopSurface: status, add, rm, stash, checkout, mv, blame
 */
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { trackedRepositories } from './repository-lifecycle.js';

const NAMES: ReadonlyArray<string> = [
  'Icon\r',
  't\tb',
  'n\nl',
  's\x01x',
  'e\x1bx',
  'd\x7fl',
  'd\x01r/f',
  'q\r/f',
];
const SORTED_NAMES = [...NAMES].sort();

const UNUSUAL_NAMES: ReadonlyArray<string> = [
  ...NAMES,
  '\n',
  '\r',
  '\x01',
  'a\n../x',
  '.\x01',
  '..\r',
  '..\x01/f',
  '.\n/f',
  '.git\r',
  '.git\x01/c',
  'git~1\t',
  ':\x01',
  '-\r',
  '#\n#',
  '"\t"',
  'd\x01r/s\x02/f',
];

const OUTSIDE_THE_REPOSITORY: ReadonlyArray<string> = [
  'a\0b',
  'a\r/../../x',
  '../\r',
  '/\r',
  '..\r/../x',
  '.git/\r',
  'a\r/.git/x',
  ':\r',
  'C:\r',
  'a\x01/..',
];

const MATCHING_NOTHING: ReadonlyArray<string> = [
  'a\r/',
  'a\r//b',
  './\r',
  '.git\r',
  '.git \r',
  '\r:x',
];

const PINNED_DATE = '1700000000 +0000';
const GIT_REFUSED_EXIT = 128;
const GIT_FAILED_EXIT = 1;

const openTracked = trackedRepositories();

const commit = (dir: string, message: string): void => {
  runGit(['-C', dir, 'commit', '-q', '--allow-empty', '-m', message], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: PINNED_DATE, GIT_COMMITTER_DATE: PINNED_DATE },
  });
};

const commitAll = (dir: string, message: string): void => {
  git(dir, 'add', '-A');
  commit(dir, message);
};

/** Bodies never hold the name: a name ending in CR would otherwise give its file CRLF endings. */
const writeAll = async (
  dir: string,
  names: ReadonlyArray<string>,
  label = 'content',
  eol = '\n',
): Promise<void> => {
  for (const [index, name] of names.entries()) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), `${label} ${index}${eol}`);
  }
};

const filesOf = async (dir: string, prefix = ''): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(path.join(dir, prefix), { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    found.push(...(entry.isDirectory() ? await filesOf(dir, relative) : [relative]));
  }
  return found.sort();
};

const contentsOf = async (dir: string): Promise<ReadonlyArray<readonly [string, string]>> =>
  Promise.all(
    (await filesOf(dir)).map(
      async (file) => [file, await readFile(path.join(dir, file), 'latin1')] as const,
    ),
  );

const snapshot = async (dir: string) => ({
  index: git(dir, 'ls-files', '-s', '-z'),
  status: git(dir, 'status', '--porcelain', '-z'),
  disk: await contentsOf(dir),
  tree: tryRunGitWithExit(['-C', dir, 'write-tree']).stdout,
});

const stashTrees = (dir: string): ReadonlyArray<string> =>
  ['stash@{0}^{tree}', 'stash@{0}^2^{tree}', 'stash@{0}^3^{tree}'].map(
    (rev) => tryRunGitWithExit(['-C', dir, 'rev-parse', '--verify', '-q', rev]).stdout,
  );

const errorData = async (act: () => Promise<unknown>): Promise<unknown> => {
  try {
    await act();
  } catch (err) {
    return (err as TsgitError).data;
  }
  return undefined;
};

const statusColumns = async (repo: Repository) => {
  const result = await repo.status();
  return {
    staged: result.changes.filter((c) => c.staged !== undefined).map((c) => String(c.path)),
    unstaged: result.changes.filter((c) => c.unstaged !== undefined).map((c) => String(c.path)),
    untracked: result.untracked.map(String).sort(),
  };
};

const gitStatusColumns = (dir: string) => {
  const rows = git(dir, 'status', '--porcelain', '-z', '--untracked-files=all')
    .split('\0')
    .filter((row) => row !== '')
    .map((row) => ({ x: row[0], y: row[1], file: row.slice(3) }));
  const filesWhere = (wanted: (row: (typeof rows)[number]) => boolean) =>
    rows
      .filter(wanted)
      .map((row) => row.file)
      .sort();
  return {
    staged: filesWhere((row) => row.x !== ' ' && row.x !== '?'),
    unstaged: filesWhere((row) => row.y !== ' ' && row.y !== '?'),
    untracked: filesWhere((row) => row.x === '?'),
  };
};

const untracked = (dir: string): Promise<void> => writeAll(dir, NAMES);

const tracked = async (dir: string): Promise<void> => {
  await writeAll(dir, NAMES);
  commitAll(dir, 'base');
};

const modified = async (dir: string): Promise<void> => {
  await tracked(dir);
  await writeAll(dir, NAMES, 'changed');
};

const ignored = async (dir: string): Promise<void> => {
  await writeFile(path.join(dir, '.gitignore'), '*\n!.gitignore\n');
  await writeAll(dir, NAMES);
};

const embeddedRepositories = async (dir: string): Promise<void> => {
  for (const name of NAMES) {
    const embedded = path.join(dir, name, 'emb');
    await mkdir(embedded, { recursive: true });
    runGit(['init', '-q', '-b', 'main', embedded]);
    commit(embedded, 'embedded');
  }
};

const crlfThenTextAttribute = async (dir: string): Promise<void> => {
  await writeAll(dir, NAMES, 'content', '\r\nsecond\r\n');
  commitAll(dir, 'base');
  await writeFile(path.join(dir, '.gitattributes'), '* text=auto\n');
};

const trackedBesidePlain = async (dir: string): Promise<void> => {
  await writeFile(path.join(dir, 'keep'), 'keep\n');
  commitAll(dir, 'plain');
  await writeAll(dir, NAMES);
};

const ignoredBesideAChange = async (dir: string): Promise<void> => {
  await writeFile(path.join(dir, '.gitignore'), '*\n!.gitignore\n!keep\n');
  await writeFile(path.join(dir, 'keep'), 'keep\n');
  commitAll(dir, 'plain');
  await writeFile(path.join(dir, 'keep'), 'changed\n');
  await writeAll(dir, NAMES);
};

const deeplyNested = async (dir: string): Promise<void> => {
  await writeFile(path.join(dir, 'keep'), 'keep\n');
  commitAll(dir, 'plain');
  await writeAll(
    dir,
    NAMES.map((name) => `d\x01/e\r/${name}`),
  );
};

/** `side` holds one content per name, `main` another, and the work tree a third. */
const twoVersions = async (dir: string): Promise<void> => {
  await tracked(dir);
  git(dir, 'checkout', '-q', '-b', 'side');
  await writeAll(dir, NAMES, 'side');
  commitAll(dir, 'side');
  git(dir, 'checkout', '-q', 'main');
  await writeAll(dir, NAMES, 'edited');
};

/** A worktree under `.git`, spelled with every link resolved, as git records it. */
const linkedWorktree = async (dir: string): Promise<string> => {
  const worktree = path.join(await realpath(dir), '.git', 'wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'wt', worktree);
  return worktree;
};

interface TwinRow {
  readonly label: string;
  readonly seed: (dir: string) => Promise<void>;
  readonly git: (dir: string) => void;
  readonly tsgit: (repo: Repository) => Promise<unknown>;
}

const gitRun =
  (...args: ReadonlyArray<string>) =>
  (dir: string): void => {
    git(dir, ...args);
  };

const GLOBS = ['Icon*', 't\t*', 'n\n*', 's\x01?', 'e*x', 'd\x7f*', 'd\x01r/*', 'q\r/*'];
const DIRECTORIES = ['d\x01r', 'q\r'];

const TWIN_ROWS: ReadonlyArray<TwinRow> = [
  {
    label: 'untracked files added with all',
    seed: untracked,
    git: gitRun('add', '-A'),
    tsgit: (repo) => repo.add([], { all: true }),
  },
  {
    label: 'untracked files added with `.`',
    seed: untracked,
    git: gitRun('add', '.'),
    tsgit: (repo) => repo.add(['.']),
  },
  {
    label: 'untracked files added by glob',
    seed: untracked,
    git: gitRun('add', '--', ...GLOBS),
    tsgit: (repo) => repo.add(GLOBS),
  },
  {
    label: 'untracked files added by their literal names',
    seed: untracked,
    git: gitRun('add', '--', ...NAMES),
    tsgit: (repo) => repo.add(NAMES),
  },
  ...NAMES.map((name) => ({
    label: `\`.\` added with ${JSON.stringify(name)} excluded`,
    seed: untracked,
    git: gitRun('add', '--', '.', `:(exclude,literal)${name}`),
    tsgit: (repo: Repository) => repo.add(['.', `!${name}`]),
  })),
  {
    label: 'embedded repositories added',
    seed: embeddedRepositories,
    git: gitRun('add', '-A'),
    tsgit: (repo) => repo.add([], { all: true }),
  },
  {
    label: 'line endings renormalized',
    seed: crlfThenTextAttribute,
    git: gitRun('add', '--renormalize', '--', ...NAMES),
    tsgit: (repo) => repo.add(NAMES, { renormalize: true }),
  },
  {
    label: 'tracked files removed',
    seed: tracked,
    git: gitRun('rm', '-q', '--', ...NAMES),
    tsgit: (repo) => repo.rm(NAMES),
  },
  {
    label: 'tracked files removed from the index only',
    seed: tracked,
    git: gitRun('rm', '-q', '--cached', '--', ...NAMES),
    tsgit: (repo) => repo.rm(NAMES, { cached: true }),
  },
  {
    label: 'directories removed recursively',
    seed: tracked,
    git: gitRun('rm', '-q', '-r', '--', ...DIRECTORIES),
    tsgit: (repo) => repo.rm(DIRECTORIES, { recursive: true }),
  },
  {
    label: 'files restored from the index',
    seed: twoVersions,
    git: gitRun('checkout', '-q', '--', ...NAMES),
    tsgit: (repo) => repo.checkout({ paths: NAMES }),
  },
  {
    label: 'files restored from another branch',
    seed: twoVersions,
    git: gitRun('checkout', '-q', 'side', '--', ...NAMES),
    tsgit: (repo) => repo.checkout({ paths: NAMES, source: 'side' }),
  },
  {
    label: 'files restored by a name given as a revision',
    seed: twoVersions,
    git: (dir) => {
      for (const name of NAMES) git(dir, 'checkout', '-q', name);
    },
    tsgit: async (repo) => {
      for (const name of NAMES) await repo.checkout({ rev: name });
    },
  },
];

interface StashRow {
  readonly label: string;
  readonly seed: (dir: string) => Promise<void>;
}

const STASH_ROWS: ReadonlyArray<StashRow> = [
  { label: 'untracked files', seed: trackedBesidePlain },
  { label: 'ignored files beside a tracked change', seed: ignoredBesideAChange },
  { label: 'files two directories deep', seed: deeplyNested },
];

const conflicting = async (dir: string): Promise<void> => {
  await tracked(dir);
  git(dir, 'checkout', '-q', '-b', 'side');
  await writeAll(dir, NAMES, 'side');
  commitAll(dir, 'side');
  git(dir, 'checkout', '-q', 'main');
  await writeAll(dir, NAMES, 'main');
  commitAll(dir, 'main');
};

/** `HEAD~1` changed every name and `HEAD` changed it again, so reverting `HEAD~1` conflicts. */
const changedTwice = async (dir: string): Promise<void> => {
  await tracked(dir);
  await writeAll(dir, NAMES, 'once');
  commitAll(dir, 'once');
  await writeAll(dir, NAMES, 'twice');
  commitAll(dir, 'twice');
};

interface ConflictRow {
  readonly label: string;
  readonly seed: (dir: string) => Promise<void>;
  readonly gitArguments: ReadonlyArray<string>;
  readonly tsgit: (repo: Repository) => Promise<unknown>;
}

const CONFLICT_ROWS: ReadonlyArray<ConflictRow> = [
  {
    label: 'merge',
    seed: conflicting,
    gitArguments: ['merge', 'side'],
    tsgit: (repo) => repo.merge.run({ rev: 'side' }),
  },
  {
    label: 'cherry-pick',
    seed: conflicting,
    gitArguments: ['cherry-pick', 'side'],
    tsgit: (repo) => repo.cherryPick.run({ commits: ['side'] }),
  },
  {
    label: 'revert',
    seed: changedTwice,
    gitArguments: ['revert', '--no-edit', 'HEAD~1'],
    tsgit: (repo) => repo.revert.run({ commits: ['HEAD~1'] }),
  },
  {
    label: 'rebase',
    seed: conflicting,
    gitArguments: ['rebase', 'side'],
    tsgit: (repo) => repo.rebase.run({ upstream: 'side' }),
  },
];

const sideAddsTheNames = async (dir: string): Promise<void> => {
  commit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  await writeAll(dir, NAMES);
  commitAll(dir, 'side');
  git(dir, 'checkout', '-q', 'main');
};

const DRIVER_PATHS_FILE = path.join('.git', 'driver-paths');

const conflictingWithADriver = async (dir: string): Promise<void> => {
  await conflicting(dir);
  git(dir, 'config', 'merge.rec.driver', `printf '%%s\\000' %P >> ${DRIVER_PATHS_FILE}; exit 1`);
  await writeFile(path.join(dir, '.git', 'info', 'attributes'), '* merge=rec\n');
};

const driverPaths = async (dir: string): Promise<ReadonlyArray<string>> =>
  (await readFile(path.join(dir, DRIVER_PATHS_FILE), 'latin1')).split('\0').sort();

interface MoveRow {
  readonly label: string;
  readonly tracked: ReadonlyArray<string>;
  readonly untracked?: ReadonlyArray<string>;
  /** Directories the move needs and no seeded file creates. */
  readonly directories?: ReadonlyArray<string>;
  readonly sources: ReadonlyArray<string>;
  readonly destination: string;
}

const seedMove =
  ({ tracked: trackedNames, untracked: loose = [], directories = [] }: Omit<MoveRow, 'label'>) =>
  async (dir: string): Promise<void> => {
    await writeAll(dir, trackedNames);
    commitAll(dir, 'base');
    await writeAll(dir, loose, 'loose');
    for (const directory of directories) {
      await mkdir(path.join(dir, directory), { recursive: true });
    }
  };

const BACKSLASH_MOVES: ReadonlyArray<MoveRow> = [
  { label: 'a source', tracked: ['a\\b'], sources: ['a\\b'], destination: 'z' },
  { label: 'a destination', tracked: ['k'], sources: ['k'], destination: 'a\\b' },
  { label: 'both ends', tracked: ['a\\b'], sources: ['a\\b'], destination: 'c\\d' },
  {
    label: 'a directory moved into',
    tracked: ['k', 'd\\e/t'],
    sources: ['k'],
    destination: 'd\\e',
  },
  {
    label: 'a directory moved into, with a trailing slash',
    tracked: ['k', 'd\\e/t'],
    sources: ['k'],
    destination: 'd\\e/',
  },
  {
    label: 'a directory source with an untracked file',
    tracked: ['d\\e/t'],
    untracked: ['d\\e/u'],
    sources: ['d\\e'],
    destination: 'z',
  },
  { label: 'a directory destination', tracked: ['d/t'], sources: ['d'], destination: 'd\\e' },
  {
    label: 'a source into a directory',
    tracked: ['c\\d', 'e/z'],
    sources: ['c\\d'],
    destination: 'e',
  },
  { label: 'the last character', tracked: ['k'], sources: ['k'], destination: 'd\\' },
  { label: 'a carriage return after it', tracked: ['k'], sources: ['k'], destination: 'a\\b\r' },
];

const controlCharacterMoves = (name: string): ReadonlyArray<MoveRow> => {
  const shown = JSON.stringify(name);
  const parent = path.posix.dirname(name);
  return [
    { label: `${shown} as the source`, tracked: [name], sources: [name], destination: 'z' },
    {
      label: `${shown} as the destination`,
      tracked: ['k'],
      directories: [parent],
      sources: ['k'],
      destination: name,
    },
    {
      label: `${shown} as the directory moved into`,
      tracked: ['k', `${name}/t`],
      sources: ['k'],
      destination: name,
    },
    {
      label: `${shown} as a directory source with an untracked file`,
      tracked: [`${name}/t`],
      untracked: [`${name}/u`],
      sources: [name],
      destination: 'z',
    },
    {
      label: `${shown} as a directory destination`,
      tracked: ['d/t'],
      directories: [parent],
      sources: ['d'],
      destination: name,
    },
  ];
};

const MOVE_ROWS: ReadonlyArray<MoveRow> = [
  ...BACKSLASH_MOVES,
  ...NAMES.flatMap(controlCharacterMoves),
];

interface RefusedMoveRow extends MoveRow {
  readonly code: string;
}

const REFUSED_MOVES: ReadonlyArray<RefusedMoveRow> = [
  {
    label: 'a missing source',
    tracked: ['k'],
    sources: ['a\\b'],
    destination: 'z',
    code: 'MV_BAD_SOURCE',
  },
  {
    label: 'an untracked source',
    tracked: ['k'],
    untracked: ['a\\b'],
    sources: ['a\\b'],
    destination: 'z',
    code: 'MV_SOURCE_NOT_TRACKED',
  },
  {
    label: 'an existing destination',
    tracked: ['a\\b', 'c\\d'],
    sources: ['a\\b'],
    destination: 'c\\d',
    code: 'MV_DESTINATION_EXISTS',
  },
];

const UNCOMMITTED_ID = '0'.repeat(40);
const PORCELAIN_HEADER = /^([0-9a-f]{40}) \d+ (\d+)/;

/** One `id line content` row per blamed line, read from `git blame --porcelain`. */
const gitBlameRows = (dir: string, name: string): ReadonlyArray<string> => {
  const rows: string[] = [];
  let header = '';
  for (const line of git(dir, 'blame', '--porcelain', '--', name).split('\n')) {
    const match = PORCELAIN_HEADER.exec(line);
    if (match !== null) header = `${match[1]} ${match[2]}`;
    if (line.startsWith('\t')) rows.push(`${header} ${line.slice(1)}`);
  }
  return rows;
};

const blameRows = async (repo: Repository, name: string): Promise<ReadonlyArray<string>> => {
  const { lines } = await repo.blame(name, { worktree: true });
  return lines.map((line) => {
    const id = line.committed ? line.commit : UNCOMMITTED_ID;
    return `${id} ${line.finalLine} ${new TextDecoder().decode(line.content).replace(/\n$/, '')}`;
  });
};

const blamed =
  (name: string, lines: number, edit: boolean) =>
  async (dir: string): Promise<void> => {
    const body = Array.from({ length: lines }, (_, index) => `line ${index}\n`);
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), body.join(''));
    commitAll(dir, 'base');
    if (edit) await writeFile(path.join(dir, name), [...body.slice(0, -1), 'edited\n'].join(''));
  };

const BACKSLASH_BLAMES = [
  { label: 'an unchanged `a\\b`', name: 'a\\b', edit: false },
  { label: 'an edited `a\\b`', name: 'a\\b', edit: true },
  { label: 'an unchanged `d\\e/x`', name: 'd\\e/x', edit: false },
];

const REFUSED_BLAMES = [
  { label: 'a missing', loose: [], data: { code: 'WORKTREE_FILE_ABSENT', path: 'a\\b' } },
  {
    label: 'an untracked',
    loose: ['a\\b'],
    data: { code: 'PATH_NOT_IN_TREE', rev: 'HEAD', path: 'a\\b' },
  },
];

describe.skipIf(!GIT_AVAILABLE || !POSIX)('control character paths interop', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('control-character-paths');
    initBothRepos(pair.peer, pair.ours);
  });
  afterEach(async () => {
    await pair.dispose();
  });

  const seedBoth = async (seed: (dir: string) => Promise<void>): Promise<void> => {
    await seed(pair.peer);
    await seed(pair.ours);
  };
  const openOurs = (): Promise<Repository> => openTracked({ cwd: pair.ours });

  describe.each([
    { label: 'untracked files', seed: untracked },
    { label: 'clean tracked files', seed: tracked },
    { label: 'modified tracked files', seed: modified },
    { label: 'ignored files', seed: ignored },
  ])('Given $label under control character names', ({ seed }) => {
    describe('When status runs', () => {
      it('Then it lists what git lists', async () => {
        // Arrange
        await seedBoth(seed);
        const repo = await openOurs();

        // Act
        const result = await statusColumns(repo);

        // Assert
        expect(result).toEqual(gitStatusColumns(pair.peer));
      });
    });
  });

  describe.each(TWIN_ROWS)('Given $label', (row) => {
    describe('When tsgit and git run the same call', () => {
      it('Then they leave the same repository', async () => {
        // Arrange
        await seedBoth(row.seed);
        const repo = await openOurs();
        row.git(pair.peer);

        // Act
        await row.tsgit(repo);

        // Assert
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe('Given ignored files under control character names', () => {
    describe('When they are added by name', () => {
      it('Then they are reported as ignored and nothing is staged, as git refuses them', async () => {
        // Arrange
        await seedBoth(ignored);
        const repo = await openOurs();
        const peer = tryRunGitWithExit(['-C', pair.peer, 'add', '--', ...NAMES]);

        // Act
        const result = await repo.add(NAMES);

        // Assert
        expect(peer.exitCode).toBe(GIT_FAILED_EXIT);
        expect(peer.stderr).toContain(`.gitignore files:\n${result.ignored.join('\n')}\nhint:`);
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe.each(NAMES)('Given no file named %j', (name) => {
    describe('When it is added', () => {
      it('Then it matches nothing, as for git', async () => {
        // Arrange
        const repo = await openOurs();
        const peer = tryRunGitWithExit(['-C', pair.peer, 'add', '--', name]);

        // Act
        const result = await errorData(() => repo.add([name]));

        // Assert
        expect(peer.exitCode).toBe(GIT_REFUSED_EXIT);
        expect(result).toEqual({ code: 'PATHSPEC_NO_MATCH', pattern: name, patterns: [name] });
        expect(git(pair.ours, 'ls-files', '-s', '-z')).toBe('');
      });
    });
  });

  describe.each(MATCHING_NOTHING)('Given the pathspec %j and no file', (pathspec) => {
    describe('When it is added', () => {
      it('Then it matches nothing, as for git', async () => {
        // Arrange
        const repo = await openOurs();
        const peer = tryRunGitWithExit(['-C', pair.peer, 'add', '--', pathspec]);

        // Act
        const result = await errorData(() => repo.add([pathspec]));

        // Assert
        expect(peer.exitCode).toBe(GIT_REFUSED_EXIT);
        expect(result).toEqual({
          code: 'PATHSPEC_NO_MATCH',
          pattern: pathspec,
          patterns: [pathspec],
        });
        expect(git(pair.ours, 'ls-files', '-s', '-z')).toBe('');
      });
    });
  });

  describe.each(OUTSIDE_THE_REPOSITORY)('Given the pathspec %j', (pathspec) => {
    describe('When it is added', () => {
      it('Then it is refused as outside the repository and nothing is staged', async () => {
        // Arrange
        await seedBoth(untracked);
        const repo = await openOurs();

        // Act
        const result = await errorData(() => repo.add([pathspec]));

        // Assert
        expect(result).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: pathspec });
        expect(git(pair.ours, 'ls-files', '-s', '-z')).toBe('');
      });
    });
  });

  describe('Given modified tracked files under control character names', () => {
    describe('When they are removed', () => {
      it('Then they are refused as for git, and kept', async () => {
        // Arrange
        await seedBoth(modified);
        const repo = await openOurs();
        const before = await snapshot(pair.ours);
        const peer = tryRunGitWithExit(['-C', pair.peer, 'rm', '-q', '--', ...NAMES]);

        // Act
        const result = await errorData(() => repo.rm(NAMES));

        // Assert
        expect(peer.exitCode).toBe(GIT_FAILED_EXIT);
        expect(result).toEqual({ code: 'RM_LOCAL_MODIFICATIONS', paths: SORTED_NAMES });
        expect(await snapshot(pair.ours)).toEqual(before);
      });
    });
  });

  describe.each(STASH_ROWS)('Given $label under control character names', ({ seed }) => {
    describe('When they are stashed with the untracked files', () => {
      it('Then the stash and the repository are the ones git makes', async () => {
        // Arrange
        await seedBoth(seed);
        const repo = await openOurs();
        git(pair.peer, 'stash', 'push', '-q', '-u');

        // Act
        await repo.stash.push({ includeUntracked: true });

        // Assert
        expect(stashTrees(pair.ours)).toEqual(stashTrees(pair.peer));
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });

    describe('When the stash is applied again', () => {
      it('Then the files are restored as git restores them', async () => {
        // Arrange
        await seedBoth(seed);
        const repo = await openOurs();
        git(pair.peer, 'stash', 'push', '-q', '-u');
        await repo.stash.push({ includeUntracked: true });
        git(pair.peer, 'stash', 'apply', '-q');

        // Act
        await repo.stash.apply();

        // Assert
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe('Given a stash git made of changes under control character names', () => {
    describe('When it is applied', () => {
      it('Then the files are restored as git restores them', async () => {
        // Arrange
        await seedBoth(modified);
        git(pair.peer, 'stash', 'push', '-q');
        git(pair.ours, 'stash', 'push', '-q');
        const repo = await openOurs();
        git(pair.peer, 'stash', 'apply', '-q');

        // Act
        await repo.stash.apply();

        // Assert
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe.each(NAMES)('Given the tracked file %j holding the pattern', (name) => {
    describe('When grep is limited to it', () => {
      it('Then it is found, as by git', async () => {
        // Arrange
        await seedBoth(tracked);
        const repo = await openOurs();
        const peer = git(pair.peer, 'grep', '-l', '-z', '-e', 'content', '--', name);

        // Act
        const result = await repo.grep({ patterns: [/content/], paths: [name] });

        // Assert
        expect(result.paths.map((hit) => `${hit.path}\0`).join('')).toBe(peer);
      });
    });
  });

  describe.each(BACKSLASH_BLAMES)('Given $label', ({ name, edit }) => {
    describe('When its work tree content is blamed', () => {
      it('Then it reports the lines git reports', async () => {
        // Arrange
        await seedBoth(blamed(name, 2, edit));
        const repo = await openOurs();
        const peer = gitBlameRows(pair.peer, name);

        // Act
        const result = await blameRows(repo, name);

        // Assert
        expect(peer).toHaveLength(2);
        expect(result).toEqual(peer);
      });
    });
  });

  describe.each(REFUSED_BLAMES)('Given $label file named with a backslash', ({ loose, data }) => {
    describe('When its work tree content is blamed', () => {
      it('Then it is refused, as by git', async () => {
        // Arrange
        await seedBoth(async (dir) => {
          await writeAll(dir, ['keep']);
          commitAll(dir, 'base');
          await writeAll(dir, loose);
        });
        const repo = await openOurs();
        const peer = tryRunGitWithExit(['-C', pair.peer, 'blame', '--porcelain', '--', 'a\\b']);

        // Act
        const result = await errorData(() => repo.blame('a\\b', { worktree: true }));

        // Assert
        expect(peer.exitCode).toBe(GIT_REFUSED_EXIT);
        expect(result).toEqual(data);
      });
    });
  });

  describe.each(NAMES.map((name) => ({ name, shown: JSON.stringify(name) })))(
    'Given an edited file named $shown',
    ({ name }) => {
      describe('When its work tree content is blamed', () => {
        it('Then it reports the lines git reports', async () => {
          // Arrange
          await seedBoth(blamed(name, 3, true));
          const repo = await openOurs();
          const peer = gitBlameRows(pair.peer, name);

          // Act
          const result = await blameRows(repo, name);

          // Assert
          expect(peer).toHaveLength(3);
          expect(result).toEqual(peer);
        });
      });
    },
  );

  describe('Given a linked worktree with untracked files under control character names', () => {
    describe('When it is removed', () => {
      it('Then it is refused as dirty and kept, as by git', async () => {
        // Arrange
        await seedBoth(trackedBesidePlain);
        const peerWorktree = await linkedWorktree(pair.peer);
        const ourWorktree = await linkedWorktree(pair.ours);
        await writeAll(peerWorktree, NAMES);
        await writeAll(ourWorktree, NAMES);
        const repo = await openOurs();
        const peer = tryRunGitWithExit(['-C', pair.peer, 'worktree', 'remove', peerWorktree]);

        // Act
        const result = await errorData(() => repo.worktree.remove(ourWorktree));

        // Assert
        expect(peer.exitCode).toBe(GIT_REFUSED_EXIT);
        expect(result).toEqual({ code: 'WORKTREE_DIRTY', path: ourWorktree });
        expect(await filesOf(ourWorktree)).toEqual(await filesOf(peerWorktree));
      });
    });
  });

  describe('Given a linked worktree with clean tracked files under control character names', () => {
    describe('When it is removed', () => {
      it('Then it is gone, as after git', async () => {
        // Arrange
        await seedBoth(tracked);
        const peerWorktree = await linkedWorktree(pair.peer);
        const ourWorktree = await linkedWorktree(pair.ours);
        const repo = await openOurs();
        git(pair.peer, 'worktree', 'remove', peerWorktree);

        // Act
        await repo.worktree.remove(ourWorktree);

        // Assert
        await expect(lstat(ourWorktree)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(lstat(peerWorktree)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    });
  });

  describe('Given submodules at control character paths', () => {
    describe('When status runs', () => {
      it('Then it is clean, as for git', async () => {
        // Arrange
        await seedBoth(async (dir) => {
          for (const name of NAMES) {
            const submodule = path.join(dir, name);
            await mkdir(submodule, { recursive: true });
            runGit(['init', '-q', '-b', 'main', submodule]);
            commit(submodule, 'sub');
          }
          commitAll(dir, 'base');
        });
        const repo = await openOurs();

        // Act
        const result = await statusColumns(repo);

        // Assert
        expect(git(pair.ours, 'ls-files', '-s', '-z').match(/160000 /g)).toHaveLength(NAMES.length);
        expect(result).toEqual(gitStatusColumns(pair.peer));
      });
    });
  });

  describe('Given untracked files under unusual names', () => {
    describe('When status runs', () => {
      it('Then every one of them is listed, as by git', async () => {
        // Arrange
        await seedBoth((dir) => writeAll(dir, UNUSUAL_NAMES));
        const repo = await openOurs();

        // Act
        const result = await statusColumns(repo);

        // Assert
        expect(result.untracked).toEqual([...UNUSUAL_NAMES].sort());
        expect(result).toEqual(gitStatusColumns(pair.peer));
      });
    });

    describe('When they are all added', () => {
      it('Then tsgit builds the index git builds', async () => {
        // Arrange
        await seedBoth((dir) => writeAll(dir, UNUSUAL_NAMES));
        const repo = await openOurs();
        git(pair.peer, 'add', '-A');

        // Act
        await repo.add([], { all: true });

        // Assert
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe.each(CONFLICT_ROWS)(
    'Given a conflicting $label under control character names',
    (row) => {
      describe('When it stops', () => {
        it('Then the index and the files are the ones git leaves', async () => {
          // Arrange
          await seedBoth(row.seed);
          const repo = await openOurs();
          const peer = tryRunGitWithExit(['-C', pair.peer, ...row.gitArguments]);

          // Act
          await row.tsgit(repo);

          // Assert
          expect(peer.exitCode).toBe(GIT_FAILED_EXIT);
          expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
        });
      });
    },
  );

  describe('Given a merge driver that records %P', () => {
    describe('When a merge hands it the control character names', () => {
      it('Then it receives the paths git hands it', async () => {
        // Arrange
        await seedBoth(conflictingWithADriver);
        const repo = await openOurs();
        tryRunGitWithExit(['-C', pair.peer, 'merge', 'side']);

        // Act
        await repo.merge.run({ rev: 'side' });

        // Assert
        expect(await driverPaths(pair.ours)).toEqual(await driverPaths(pair.peer));
        expect(await driverPaths(pair.peer)).toEqual(['', ...SORTED_NAMES]);
      });
    });
  });

  describe('Given a branch that adds files under control character names', () => {
    describe('When it is checked out', () => {
      it('Then the files written are the ones git writes', async () => {
        // Arrange
        await seedBoth(sideAddsTheNames);
        const repo = await openOurs();
        git(pair.peer, 'checkout', '-q', 'side');

        // Act
        await repo.checkout({ rev: 'side' });

        // Assert
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });

    describe('When status runs after checking it out', () => {
      it('Then it is clean', async () => {
        // Arrange
        await seedBoth(sideAddsTheNames);
        const repo = await openOurs();
        await repo.checkout({ rev: 'side' });

        // Act
        const result = await repo.status();

        // Assert
        expect(result.clean).toBe(true);
      });
    });
  });

  describe.each(MOVE_ROWS)('Given the move of $label', (row) => {
    describe('When tsgit and git run it', () => {
      it('Then they leave the same repository', async () => {
        // Arrange
        await seedBoth(seedMove(row));
        const repo = await openOurs();
        git(pair.peer, 'mv', '--', ...row.sources, row.destination);

        // Act
        await repo.mv(row.sources, row.destination);

        // Assert
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe.each(REFUSED_MOVES)('Given a backslash name and $label', (row) => {
    describe('When it is moved', () => {
      it('Then it is refused as for git, and nothing moves', async () => {
        // Arrange
        await seedBoth(seedMove(row));
        const repo = await openOurs();
        const before = await snapshot(pair.ours);
        const peer = tryRunGitWithExit([
          '-C',
          pair.peer,
          'mv',
          '--',
          ...row.sources,
          row.destination,
        ]);

        // Act
        const result = await errorData(() => repo.mv(row.sources, row.destination));

        // Assert
        expect(peer.exitCode).toBe(GIT_REFUSED_EXIT);
        expect(result).toEqual({
          code: row.code,
          source: row.sources[0],
          destination: row.destination,
        });
        expect(await snapshot(pair.ours)).toEqual(before);
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });

  describe('Given a missing backslash name', () => {
    describe('When it is moved with skipErrors', () => {
      it('Then it is skipped and nothing moves, as with git mv -k', async () => {
        // Arrange
        await seedBoth(seedMove({ tracked: ['k'], sources: [], destination: 'z' }));
        const repo = await openOurs();
        const before = await snapshot(pair.ours);
        git(pair.peer, 'mv', '-k', '--', 'a\\b', 'z');

        // Act
        const result = await repo.mv(['a\\b'], 'z', { skipErrors: true });

        // Assert
        expect(result).toEqual({ moved: [], skipped: [{ source: 'a\\b', reason: 'bad-source' }] });
        expect(await snapshot(pair.ours)).toEqual(before);
        expect(await snapshot(pair.ours)).toEqual(await snapshot(pair.peer));
      });
    });
  });
});
