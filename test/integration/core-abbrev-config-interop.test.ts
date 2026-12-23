/**
 * Cross-tool interop — an unusable `core.abbrev`, `core.quotePath`,
 * `diff.suppressBlankEmpty` or `diff.indentHeuristic`. git reads the `core` keys
 * while it loads its default config, so every command refuses before it writes
 * anything. The `diff` keys refuse only in the commands that load the diff
 * config (`blame` only the heuristic). In both cases the first unusable entry of
 * the file is the one git names. Each row runs real git and tsgit on copies of
 * one seed, compares git's stderr with tsgit's structured refusal, and checks
 * that neither side changed a byte of the repository.
 *
 * @proves
 *   surface:        config
 *   bucket:         cross-tool-interop
 *   unique:         an unusable core.abbrev, core.quotePath or diff display boolean refuses the same commands as git before any write
 *   interopSurface: config
 */
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openRepository, type Repository } from '../../src/index.node.js';
import { GIT_AVAILABLE, runGit, tryRunGitWithExit } from './interop-helpers.js';

const ROW_TIMEOUT = 60_000;
const AUTHOR = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

let root: string;
let seed: string;
let copies = 0;

const commitFile = (dir: string, name: string, content: string): void => {
  writeFileSync(path.join(dir, name), content);
  runGit(['-C', dir, 'add', name]);
  runGit(['-C', dir, 'commit', '-q', '-m', name]);
};

/** `main` and `side` diverge, one stash entry exists, and a tracked file is dirty. */
const buildSeed = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir]);
  const settings = [
    ['user.name', AUTHOR.name],
    ['user.email', AUTHOR.email],
    ['commit.gpgsign', 'false'],
    ['merge.conflictStyle', 'merge'],
  ] as const;
  for (const [key, value] of settings) runGit(['-C', dir, 'config', key, value]);
  commitFile(dir, 'base.txt', 'base\n');
  runGit(['-C', dir, 'checkout', '-q', '-b', 'side']);
  commitFile(dir, 'side.txt', 'side\n');
  runGit(['-C', dir, 'checkout', '-q', 'main']);
  commitFile(dir, 'main.txt', 'main\n');
  writeFileSync(path.join(dir, 'base.txt'), 'stashed\n');
  runGit(['-C', dir, 'stash', 'push', '-q']);
  writeFileSync(path.join(dir, 'main.txt'), 'dirty\n');
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-core-abbrev-')));
  seed = path.join(root, 'seed');
  buildSeed(seed);
}, ROW_TIMEOUT);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A copy of the seed with `lines` appended under `[<section>]`. */
const copyWith = (lines: string, section = 'core'): string => {
  copies += 1;
  const dir = path.join(root, `copy-${copies}`);
  cpSync(seed, dir, { recursive: true, verbatimSymlinks: true });
  appendFileSync(path.join(dir, '.git', 'config'), `[${section}]\n${lines}`);
  return dir;
};

/** Every file of the repository with its bytes: work tree, index, refs, reflogs and objects. */
const listing = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => `${path.relative(dir, file)} ${readFileSync(file).toString('hex')}`)
    .sort();

interface Refusal {
  readonly code: string;
  readonly key: string;
  readonly source: string;
  readonly value?: string;
  readonly reason?: string;
  readonly line?: number;
}

/** What git prints for tsgit's refusal; an out-of-range number carries no line in the data. */
const gitTextOf = (dir: string, data: Refusal): string => {
  const source = path.relative(dir, data.source);
  if (data.code === 'CONFIG_MISSING_VALUE') {
    return `error: missing value for '${data.key}'\nfatal: bad config variable '${data.key}' in file '${source}' at line ${data.line}\n`;
  }
  if (data.code === 'CONFIG_BAD_BOOLEAN_VALUE') {
    return `fatal: bad boolean config value '${data.value}' for '${data.key}'\n`;
  }
  if (data.reason === 'out of range') {
    return `error: abbrev length out of range: ${data.value}\nfatal: bad config variable '${data.key}' in file '${source}' at line `;
  }
  return `fatal: bad numeric config value '${data.value}' for '${data.key}' in file ${source}: ${data.reason}\n`;
};

const refusalOf = async (
  dir: string,
  run: (repo: Repository) => Promise<unknown>,
): Promise<Refusal | undefined> => {
  const repo = await openRepository({ cwd: dir });
  try {
    await run(repo);
    return undefined;
  } catch (err) {
    return (err as { readonly data: Refusal }).data;
  } finally {
    await repo.dispose();
  }
};

interface Command {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
  /** Puts the seed copy in the state the command needs to reach its config. */
  readonly prepare?: (dir: string) => void;
}

const COMMANDS: ReadonlyArray<Command> = [
  { name: 'status', args: ['status'], run: (repo) => repo.status() },
  {
    name: 'merge',
    args: ['merge', '-m', 'm', 'side'],
    run: (repo) => repo.merge.run({ rev: 'side', message: 'm', author: AUTHOR }),
  },
  {
    name: 'cherry-pick',
    args: ['cherry-pick', 'side'],
    run: (repo) => repo.cherryPick.run({ commits: ['side'] }),
  },
  {
    name: 'revert',
    args: ['revert', '--no-edit', 'HEAD'],
    run: (repo) => repo.revert.run({ commits: ['HEAD'] }),
  },
  {
    name: 'rebase',
    args: ['rebase', 'side'],
    run: (repo) => repo.rebase.run({ upstream: 'side' }),
  },
  { name: 'stash push', args: ['stash', 'push'], run: (repo) => repo.stash.push() },
  { name: 'stash apply', args: ['stash', 'apply'], run: (repo) => repo.stash.apply() },
];

const VALUES = [
  { setting: 'abbrev = 2', line: '\tabbrev = 2\n' },
  { setting: 'abbrev = abc', line: '\tabbrev = abc\n' },
  { setting: 'a valueless abbrev', line: '\tabbrev\n' },
  { setting: 'quotePath = maybe', line: '\tquotePath = maybe\n' },
] as const;

const ORDERS = [
  { lines: '\tabbrev = 2\n\tignorecase = bogus\n', key: 'core.abbrev' },
  { lines: '\tignorecase = bogus\n\tabbrev = 2\n', key: 'core.ignorecase' },
  { lines: '\tquotePath = maybe\n\tignorecase = bogus\n', key: 'core.quotepath' },
  { lines: '\tignorecase = bogus\n\tquotePath = maybe\n', key: 'core.ignorecase' },
] as const;

const pick = (...names: ReadonlyArray<string>): ReadonlyArray<Command> =>
  COMMANDS.filter((command) => names.includes(command.name));

const BLAME: Command = {
  name: 'blame',
  args: ['blame', 'main.txt'],
  run: (repo) => repo.blame('main.txt'),
};

/**
 * git's rebase reads the diff config only past its clean-tree check, which
 * rewrites the index when a copy left its stat data stale: clean and refresh first.
 */
const cleanTree = (dir: string): void => {
  writeFileSync(path.join(dir, 'main.txt'), 'main\n');
  utimesSync(path.join(dir, 'main.txt'), AUTHOR.timestamp, AUTHOR.timestamp);
  runGit(['-C', dir, 'update-index', '--refresh']);
};

/** One command per refusing class: status, ui and basic. */
const DIFF_COMMANDS: ReadonlyArray<Command> = [
  ...pick('status', 'merge', 'cherry-pick'),
  ...pick('rebase').map((command) => ({ ...command, prepare: cleanTree })),
];

const DIFF_VALUES = [
  { setting: 'suppressBlankEmpty = maybe', line: '\tsuppressBlankEmpty = maybe\n' },
  { setting: 'suppress-blank-empty = maybe', line: '\tsuppress-blank-empty = maybe\n' },
  { setting: 'indentHeuristic = maybe', line: '\tindentHeuristic = maybe\n' },
] as const;

const DRIVER_VALUES = ['xfuncname', 'funcname', 'algorithm'] as const;

const DIFF_ORDERS = [
  {
    label: 'the blank key before core.ignorecase',
    config: '\tsuppressBlankEmpty = maybe\n[core]\n\tignorecase = bogus\n',
    section: 'diff',
    key: 'diff.suppressblankempty',
  },
  {
    label: 'the heuristic before core.ignorecase',
    config: '\tindentHeuristic = maybe\n[core]\n\tignorecase = bogus\n',
    section: 'diff',
    key: 'diff.indentheuristic',
  },
  {
    label: 'core.ignorecase before the blank key',
    config: '\tignorecase = bogus\n[diff]\n\tsuppressBlankEmpty = maybe\n',
    section: 'core',
    key: 'core.ignorecase',
  },
  {
    label: 'core.ignorecase before the heuristic',
    config: '\tignorecase = bogus\n[diff]\n\tindentHeuristic = maybe\n',
    section: 'core',
    key: 'core.ignorecase',
  },
  {
    label: 'the heuristic before the blank key',
    config: '\tindentHeuristic = maybe\n\tsuppressBlankEmpty = maybe\n',
    section: 'diff',
    key: 'diff.indentheuristic',
  },
] as const;

/** Runs `command` with git and with tsgit, each in its own copy holding the bad lines. */
const runBoth = async (lines: string, section: string, { args, run, prepare }: Command) => {
  const gitDir = copyWith(lines, section);
  const ourDir = copyWith(lines, section);
  prepare?.(gitDir);
  prepare?.(ourDir);
  const before = [listing(gitDir), listing(ourDir)];
  const git = tryRunGitWithExit(['-C', gitDir, ...args]);
  const refusal = await refusalOf(ourDir, run);
  return { git, refusal, ourDir, before, after: [listing(gitDir), listing(ourDir)] };
};

const expectSameRefusal = ({
  git,
  refusal,
  ourDir,
  before,
  after,
}: Awaited<ReturnType<typeof runBoth>>): void => {
  expect(git.exitCode).toBe(128);
  expect(refusal).toBeDefined();
  expect(git.stderr).toContain(gitTextOf(ourDir, refusal as Refusal));
  expect(after).toEqual(before);
};

describe.skipIf(!GIT_AVAILABLE)(
  'config interop — unusable core.abbrev, core.quotePath or diff booleans',
  () => {
    describe.each(VALUES)('Given $setting', ({ line }) => {
      describe.each(COMMANDS)('When git and tsgit run $name', (command) => {
        it(
          'Then both refuse with the same text and write nothing',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(line, 'core', command);

            // Assert
            expectSameRefusal(result);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(ORDERS)('Given two bad keys where $key comes first', ({ lines, key }) => {
      describe('When git and tsgit run status', () => {
        it(
          'Then both name that key',
          async () => {
            // Arrange
            const dir = copyWith(lines);
            const git = tryRunGitWithExit(['-C', dir, 'status']);
            const sut = refusalOf;

            // Act
            const result = await sut(dir, (repo) => repo.status());

            // Assert
            expect(git.exitCode).toBe(128);
            expect(git.stderr).toContain(`'${key}'`);
            expect(result?.key).toBe(key);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(DIFF_VALUES)('Given diff.$setting', ({ line }) => {
      describe.each(DIFF_COMMANDS)('When git and tsgit run $name', (command) => {
        it(
          'Then both refuse with the same text and write nothing',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(line, 'diff', command);

            // Assert
            expectSameRefusal(result);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given diff.indentHeuristic = maybe', () => {
      describe('When git and tsgit run blame', () => {
        it(
          'Then both refuse with the same text and write nothing',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut('\tindentHeuristic = maybe\n', 'diff', BLAME);

            // Assert
            expectSameRefusal(result);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given diff.suppressBlankEmpty = maybe', () => {
      describe('When git and tsgit run blame', () => {
        it(
          'Then both run',
          async () => {
            // Arrange
            const dir = copyWith('\tsuppressBlankEmpty = maybe\n', 'diff');
            const git = tryRunGitWithExit(['-C', dir, ...BLAME.args]);
            const sut = refusalOf;

            // Act
            const result = await sut(dir, BLAME.run);

            // Assert
            expect(git.exitCode).toBe(0);
            expect(result).toBeUndefined();
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(DRIVER_VALUES)('Given a valueless diff.x.%s', (key) => {
      describe.each([...pick('status'), BLAME])('When git and tsgit run $name', (command) => {
        it(
          'Then both refuse with the same text and write nothing',
          async () => {
            // Arrange
            const sut = runBoth;

            // Act
            const result = await sut(`\t${key}\n`, 'diff "x"', command);

            // Assert
            expectSameRefusal(result);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(DIFF_ORDERS)('Given $label', ({ config, section, key }) => {
      describe('When git and tsgit run status', () => {
        it(
          'Then both name that key',
          async () => {
            // Arrange
            const dir = copyWith(config, section);
            const git = tryRunGitWithExit(['-C', dir, 'status']);
            const sut = refusalOf;

            // Act
            const result = await sut(dir, (repo) => repo.status());

            // Assert
            expect(git.exitCode).toBe(128);
            expect(git.stderr).toContain(`'${key}'`);
            expect(result?.key).toBe(key);
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
