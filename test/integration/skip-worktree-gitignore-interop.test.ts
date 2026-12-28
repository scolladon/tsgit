/**
 * Cross-tool interop — a .gitignore flagged skip-worktree and absent from the work tree gives
 * its rules from the index, for every command that reads ignore rules: the reporting commands
 * and the judges that overwrite or remove ignored files alike. One state has the file on disk
 * with CRLF line ends, as git writes it under core.autocrlf: its rules are the same.
 *
 * @proves
 *   surface:        status, isIgnored, add, stash, checkout, merge
 *   bucket:         cross-tool-interop
 *   unique:         a skip-worktree .gitignore absent from the work tree is read from the index by every command, as git does
 *   interopSurface: status
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { FilePath } from '../../src/domain/objects/object-id.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  makePeerPair,
  type PeerPair,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { IDENTITY_CONFIG } from './merge-twin-fixtures.js';
import { stopState } from './rename-twin-fixtures.js';
import { tickSecond } from './skip-worktree-uptodate-fixtures.js';
import { statObservables } from './stat-observables.js';
import { EPOCH, MERGE_ENV } from './virtual-base-fixtures.js';

const IGNORED_FILE = 'other/z.tmp';
const IGNORED_DIRECTORY_FILE = 'other/zd/a.tmp';
const GITIGNORE = 'other/.gitignore';

const write = (dir: string, name: string, text: string): void => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
};

const gitDated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: MERGE_ENV });

const commitAll = (dir: string, message: string, add: ReadonlyArray<string>): void => {
  gitDated(dir, 'add', ...add);
  gitDated(dir, 'commit', '-qm', message);
};

const buildSeed = (dir: string): void => {
  gitDated(dir, 'init', '-q', '-b', 'main', '.');
  for (const [key, value] of IDENTITY_CONFIG) gitDated(dir, 'config', key, value);
  write(dir, 'keep', 'k\n');
  write(dir, GITIGNORE, '*.tmp\n');
  write(dir, 'other/o2', 'o2\n');
  commitAll(dir, 'base', ['.']);
  gitDated(dir, 'checkout', '-qb', 'clash');
  write(dir, 'keep', 'c\n');
  write(dir, 'other/zd', 'zd\n');
  commitAll(dir, 'clash', ['.']);
  gitDated(dir, 'checkout', '-q', 'main');
  write(dir, 'keep', 'm\n');
  gitDated(dir, 'commit', '-qam', 'm');
  gitDated(dir, 'checkout', '-qb', 'occ');
  write(dir, IGNORED_FILE, 'T\n');
  write(dir, 'other/zd', 'zd\n');
  commitAll(dir, 'occ', ['-f', '.']);
  gitDated(dir, 'checkout', '-q', 'main');
};

type StateName =
  'flagged-absent' | 'deleted' | 'differing' | 'flagged-present' | 'plain' | 'autocrlf';

interface GitignoreState {
  readonly name: StateName;
  /** The rules of other/.gitignore reach the ignore reader. */
  readonly rules: boolean;
  readonly prepare: (dir: string) => void;
}

const flagIt = (dir: string): void => {
  gitDated(dir, 'update-index', '--skip-worktree', GITIGNORE);
};

/** git writes the file again under `core.autocrlf`, so each of its lines ends in CRLF. */
const checkedOutInCrlf = (dir: string): void => {
  gitDated(dir, 'config', 'core.autocrlf', 'true');
  rmSync(join(dir, GITIGNORE));
  gitDated(dir, 'checkout', '-q', '--', GITIGNORE);
};

const STATES: ReadonlyArray<GitignoreState> = [
  {
    name: 'flagged-absent',
    rules: true,
    prepare: (dir) => {
      flagIt(dir);
      rmSync(join(dir, GITIGNORE));
    },
  },
  { name: 'deleted', rules: false, prepare: (dir) => rmSync(join(dir, GITIGNORE)) },
  {
    name: 'differing',
    rules: false,
    prepare: (dir) => {
      flagIt(dir);
      write(dir, GITIGNORE, '*.log\n');
    },
  },
  { name: 'flagged-present', rules: true, prepare: flagIt },
  { name: 'plain', rules: true, prepare: () => undefined },
  { name: 'autocrlf', rules: true, prepare: checkedOutInCrlf },
];

interface GitRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** What tsgit returned, and the part of it a row compares with git's own listing. */
interface Ran {
  readonly result: object;
  readonly listed?: unknown;
}

type Outcome =
  | { readonly kind: 'value'; readonly value: Ran }
  | { readonly kind: 'refused'; readonly data: object };

interface Expected {
  readonly exitCode: number;
  readonly tsgit: object;
}

type Listing = (dir: string, run: GitRun) => unknown;

interface Command {
  readonly name: string;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<Ran>;
  readonly expected: (state: GitignoreState) => Expected;
  readonly listing?: Listing;
}

const linesOf = (text: string): ReadonlyArray<string> =>
  text.split('\n').filter((line) => line !== '');

const sorted = (names: ReadonlyArray<string>): ReadonlyArray<string> => [...names].sort();

const byRules =
  (withRules: Expected, without: (state: GitignoreState) => Expected) =>
  (state: GitignoreState): Expected =>
    state.rules ? withRules : without(state);

const same = (expected: Expected) => (): Expected => expected;

const cachedNames = (dir: string, filter: string): ReadonlyArray<string> =>
  linesOf(git(dir, 'diff', '--cached', '--name-only', `--diff-filter=${filter}`));

const ignoredByGit = (stderr: string): ReadonlyArray<string> => {
  const header = linesOf(stderr).findIndex((line) =>
    line.startsWith('The following paths are ignored'),
  );
  if (header === -1) return [];
  const rest = linesOf(stderr).slice(header + 1);
  const end = rest.findIndex((line) => line.startsWith('hint:'));
  return rest.slice(0, end === -1 ? rest.length : end);
};

interface Added {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly ignored: ReadonlyArray<string>;
}

const addListing: Listing = (dir, run): Added => ({
  added: sorted(cachedNames(dir, 'A')),
  removed: sorted(cachedNames(dir, 'D')),
  ignored: sorted(ignoredByGit(run.stderr)),
});

const addedOf = (result: Added): Ran => ({
  result,
  listed: {
    added: sorted(result.added),
    removed: sorted(result.removed),
    ignored: sorted(result.ignored),
  },
});

const NOT_IGNORED_UNTRACKED = [IGNORED_FILE, IGNORED_DIRECTORY_FILE];
const IN_THE_WAY = { localChanges: [], untracked: ['other/z.tmp', 'other/zd'] };

const COMMANDS: ReadonlyArray<Command> = [
  {
    name: 'status',
    git: ['status', '--porcelain=v1', '-uall'],
    run: async (repo) => {
      const result = await repo.status({});
      return { result, listed: sorted(result.untracked) };
    },
    expected: byRules(
      { exitCode: 0, tsgit: { untracked: [] } },
      same({ exitCode: 0, tsgit: { untracked: NOT_IGNORED_UNTRACKED } }),
    ),
    listing: (_dir, run) =>
      sorted(
        linesOf(run.stdout)
          .filter((line) => line.startsWith('?? '))
          .map((line) => line.slice(3)),
      ),
  },
  {
    name: 'check-ignore',
    git: ['check-ignore', IGNORED_FILE, IGNORED_DIRECTORY_FILE],
    run: async (repo) => {
      const result = await repo.primitives.isIgnored(
        [IGNORED_FILE, IGNORED_DIRECTORY_FILE].map((path) => ({ path: FilePath.from(path) })),
      );
      return { result, listed: sorted(result.filter((m) => m.ignored).map((m) => m.path)) };
    },
    expected: byRules(
      { exitCode: 0, tsgit: [{ ignored: true }, { ignored: true }] },
      same({ exitCode: 1, tsgit: [{ ignored: false }, { ignored: false }] }),
    ),
    listing: (_dir, run) => sorted(linesOf(run.stdout)),
  },
  {
    name: 'add dir',
    git: ['add', 'other'],
    run: async (repo) => addedOf(await repo.add(['other'], {})),
    expected: byRules({ exitCode: 0, tsgit: { added: [], ignored: [] } }, (state) => ({
      exitCode: 0,
      tsgit: {
        added: NOT_IGNORED_UNTRACKED,
        removed: state.name === 'deleted' ? [GITIGNORE] : [],
      },
    })),
    listing: addListing,
  },
  {
    name: 'add path',
    git: ['add', IGNORED_FILE],
    run: async (repo) => addedOf(await repo.add([IGNORED_FILE], {})),
    expected: byRules(
      { exitCode: 1, tsgit: { added: [], ignored: [IGNORED_FILE] } },
      same({ exitCode: 0, tsgit: { added: [IGNORED_FILE] } }),
    ),
    listing: addListing,
  },
  {
    name: 'stash -u',
    git: ['stash', 'push', '-q', '-u'],
    run: async (repo) => {
      const result = await repo.stash.push({ includeUntracked: true });
      return { result, listed: result.kind };
    },
    expected: byRules(
      { exitCode: 0, tsgit: { kind: 'no-local-changes' } },
      same({ exitCode: 0, tsgit: { kind: 'saved' } }),
    ),
    listing: (dir) => (git(dir, 'stash', 'list') === '' ? 'no-local-changes' : 'saved'),
  },
  {
    name: 'checkout',
    git: ['checkout', '-q', 'occ'],
    run: async (repo) => ({ result: await repo.checkout({ rev: 'occ' }) }),
    expected: byRules(
      { exitCode: 0, tsgit: { branch: 'refs/heads/occ' } },
      same({ exitCode: 1, tsgit: { code: 'CHECKOUT_OVERWRITE_DIRTY', ...IN_THE_WAY } }),
    ),
  },
  {
    name: 'ff merge',
    git: ['merge', '-q', 'occ'],
    run: async (repo) => ({ result: await repo.merge.run({ rev: 'occ' }) }),
    expected: byRules(
      { exitCode: 0, tsgit: { kind: 'fast-forward' } },
      same({ exitCode: 1, tsgit: { code: 'WORKING_TREE_DIRTY', ...IN_THE_WAY } }),
    ),
  },
  {
    name: 'conflicting merge',
    git: ['merge', 'clash'],
    run: async (repo) => ({ result: await repo.merge.run({ rev: 'clash' }) }),
    expected: byRules(
      { exitCode: 1, tsgit: { kind: 'conflict', conflicts: [{ path: 'keep', type: 'content' }] } },
      same({
        exitCode: 2,
        tsgit: { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['other/zd'] },
      }),
    ),
  },
];

const refusalOf = (error: unknown): Outcome => {
  if (error instanceof TsgitError) return { kind: 'refused', data: error.data };
  throw error;
};

const runTsgit = async (dir: string, command: Command): Promise<Outcome> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: dir });
  try {
    return await command.run(repo).then((value): Outcome => ({ kind: 'value', value }), refusalOf);
  } finally {
    await repo.dispose();
    vi.useRealTimers();
  }
};

const runGitCommand = (dir: string, command: Command): GitRun =>
  tryRunGitWithExit(['-C', dir, '-c', 'merge.conflictStyle=merge', ...command.git], {
    env: MERGE_ENV,
  });

const afterRun = (dir: string) => ({
  state: stopState(dir),
  index: git(dir, 'ls-files', '-s', '-v'),
  refs: git(dir, 'for-each-ref'),
  stat: statObservables(dir),
});

const readIfFile = (dir: string, name: string): string | undefined =>
  statSync(join(dir, name), { throwIfNoEntry: false })?.isFile() === true
    ? readFileSync(join(dir, name), 'utf8')
    : undefined;

/** What git destroys when it clears the ignored files in its way, and what it keeps otherwise. */
const DESTROYED: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  checkout: [
    [IGNORED_FILE, 'T\n'],
    ['other/zd', 'zd\n'],
  ],
  'ff merge': [
    [IGNORED_FILE, 'T\n'],
    ['other/zd', 'zd\n'],
  ],
  'conflicting merge': [
    [IGNORED_FILE, 'u\n'],
    ['other/zd', 'zd\n'],
  ],
  'stash -u': [
    [IGNORED_FILE, 'u\n'],
    [IGNORED_DIRECTORY_FILE, 'a\n'],
  ],
};

const ROWS = STATES.flatMap((state) =>
  COMMANDS.map((command) => [state.name, command.name, state, command] as const),
);

describe.skipIf(!GIT_AVAILABLE)('skip-worktree .gitignore interop', { timeout: 60_000 }, () => {
  const pairs: PeerPair[] = [];
  let seed = '';

  beforeAll(() => {
    seed = mkdtempSync(join(tmpdir(), 'tsgit-interop-gitignore-seed-'));
    buildSeed(seed);
  });

  afterAll(() => {
    rmSync(seed, { recursive: true, force: true });
  });

  afterEach(async () => {
    await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
  });

  const prepareBoth = async (state: GitignoreState): Promise<PeerPair> => {
    const pair = await makePeerPair('gitignore-rows');
    pairs.push(pair);
    const dirs = [pair.peer, pair.ours];
    for (const dir of dirs) cpSync(seed, dir, { recursive: true });
    await tickSecond();
    for (const dir of dirs) gitDated(dir, 'update-index', '-q', '--refresh');
    for (const dir of dirs) state.prepare(dir);
    for (const dir of dirs) {
      write(dir, IGNORED_FILE, 'u\n');
      write(dir, IGNORED_DIRECTORY_FILE, 'a\n');
    }
    return pair;
  };

  describe.each(ROWS)(
    'Given other/.gitignore %s, When %s runs',
    (_state, _command, state, command) => {
      it("Then the verdict, the files, the index and the stat data match git's", async () => {
        // Arrange
        const pair = await prepareBoth(state);
        const sut = runTsgit;

        // Act
        const run = runGitCommand(pair.peer, command);
        const outcome = await sut(pair.ours, command);

        // Assert
        const expected = command.expected(state);
        expect(run.exitCode).toBe(expected.exitCode);
        expect(outcome.kind === 'value' ? outcome.value.result : outcome.data).toMatchObject(
          expected.tsgit,
        );
        if (outcome.kind === 'value' && command.listing !== undefined) {
          expect(outcome.value.listed).toEqual(command.listing(pair.peer, run));
        }
        expect(afterRun(pair.ours)).toEqual(afterRun(pair.peer));
        if (state.name === 'autocrlf') {
          for (const dir of [pair.peer, pair.ours]) {
            expect(readIfFile(dir, GITIGNORE)).toBe('*.tmp\r\n');
          }
        }
        if (state.name === 'flagged-absent') {
          for (const [name, text] of DESTROYED[command.name] ?? []) {
            expect(readIfFile(pair.peer, name)).toBe(text);
            expect(readIfFile(pair.ours, name)).toBe(text);
          }
        }
      });
    },
  );
});
