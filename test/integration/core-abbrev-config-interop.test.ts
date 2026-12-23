/**
 * Cross-tool interop — an unusable `core.abbrev` or `core.quotePath`. git reads
 * both while it loads its default config, so every command refuses before it
 * writes anything, and the first unusable entry of the file is the one it names.
 * Each row runs real git and tsgit on copies of one seed, compares git's
 * stderr with tsgit's structured refusal, and checks that neither side
 * changed a byte of the repository.
 *
 * @proves
 *   surface:        config
 *   bucket:         cross-tool-interop
 *   unique:         an unusable core.abbrev or core.quotePath refuses status and every replaying command before any write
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

/** A copy of the seed with `lines` appended under `[core]`. */
const copyWith = (lines: string): string => {
  copies += 1;
  const dir = path.join(root, `copy-${copies}`);
  cpSync(seed, dir, { recursive: true, verbatimSymlinks: true });
  appendFileSync(path.join(dir, '.git', 'config'), `[core]\n${lines}`);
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

describe.skipIf(!GIT_AVAILABLE)('config interop — unusable core.abbrev or core.quotePath', () => {
  describe.each(VALUES)('Given $setting', ({ line }) => {
    describe.each(COMMANDS)('When git and tsgit run $name', ({ args, run }) => {
      it(
        'Then both refuse with the same text and write nothing',
        async () => {
          // Arrange
          const gitDir = copyWith(line);
          const ourDir = copyWith(line);
          const gitBefore = listing(gitDir);
          const ourBefore = listing(ourDir);
          const git = tryRunGitWithExit(['-C', gitDir, ...args]);
          const sut = refusalOf;

          // Act
          const result = await sut(ourDir, run);

          // Assert
          expect(git.exitCode).toBe(128);
          expect(result).toBeDefined();
          expect(git.stderr).toContain(gitTextOf(ourDir, result as Refusal));
          expect(listing(gitDir)).toEqual(gitBefore);
          expect(listing(ourDir)).toEqual(ourBefore);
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
});
