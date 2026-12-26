/**
 * Cross-tool interop — reflog text that is not UTF-8. git and tsgit each run one command on their
 * copy of one history, and the logs they leave are compared byte for byte.
 *
 * @proves
 *   surface:        reflog
 *   bucket:         cross-tool-interop
 *   unique:         reflog bytes outside UTF-8 are written, copied and read as git does
 *   interopSurface: reflog, reftable
 */
// cspell:words AUTOCOMPACTION
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { amendWith } from './commit-text-fixtures.js';
import { GIT_AVAILABLE, runGit, runGitBytes } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

type Backend = 'files' | 'reftable';

const BACKENDS: ReadonlyArray<Backend> = ['files', 'reftable'];
const POSIX = process.platform !== 'win32';
const EPOCH_MILLIS = 1_700_000_000_000;
const ROW_TIMEOUT = 60_000;
const PERSON = 'A <a@x> 1700000000 +0000';
/** With `--date=raw`, `%gd` is the ref and the time of the entry: `HEAD@{1700000000 +0000}`. */
const LOG_FORMAT = ['--date=raw', '--format=%H%x00%gd%x00%gn%x00%ge%x00%gs'];

const root = mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-reflog-'));
let made = 0;

const initRepo = (backend: Backend): string => {
  made += 1;
  const dir = path.join(root, `r${made}`);
  runGit(['init', '-q', '-b', 'main', `--ref-format=${backend}`, dir], { env: DATED_ENV });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  return dir;
};

/** Node cannot pass a raw byte in `argv`; `$(printf '\351')` in a shell can. */
const shell = (dir: string, script: string): void => {
  execFileSync('sh', ['-c', script], { cwd: dir, env: DATED_ENV });
};

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

const idOf = (dir: string, rev: string): ObjectId => git(dir, 'rev-parse', rev).trim() as ObjectId;

/** `git commit -F` with a message given as one character per byte. */
const commitBytes = (dir: string, message: string): void => {
  writeFileSync(path.join(dir, '.git', 'raw-message'), Buffer.from(message, 'latin1'));
  git(dir, 'commit', '-q', '--allow-empty', '-F', '.git/raw-message');
};

/** base, then side's `caf\xE9` and main's `h\xE9ad`, both stored raw. HEAD on main. */
const seedHistory = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  write(dir, 's', 's\n');
  commitAll(dir, 's');
  amendWith(dir, { headers: '', message: 'caf\xE9\n', person: PERSON });
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'm', 'm\n');
  commitAll(dir, 'm');
  amendWith(dir, { headers: '', message: 'h\xE9ad\n', person: PERSON });
};

const seedDirty = (dir: string): void => {
  seedHistory(dir);
  write(dir, 'c', 'changed\n');
};

/** `seedHistory`, then two raw entries in refs/stash and in the logs of side, main and HEAD. */
const seedLogs = (dir: string): void => {
  seedHistory(dir);
  for (const content of ['1\n', '2\n']) {
    write(dir, 'c', content);
    git(dir, 'stash', 'push', '-q');
  }
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, 'un\xE9');
  commitBytes(dir, 'deux\xE9');
  git(dir, 'checkout', '-q', 'main');
  commitBytes(dir, 'one\xE9');
  commitBytes(dir, 'two\xE9');
};

const filesUnder = (dir: string, prefix: string): ReadonlyArray<string> =>
  readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(prefix, entry.name);
    return entry.isDirectory() ? filesUnder(dir, name) : [name];
  });

const reflogOf = (dir: string, ref: string): string =>
  latin1(runGitBytes(['-C', dir, 'reflog', 'show', ...LOG_FORMAT, ref]));

const refsOf = (dir: string): ReadonlyArray<string> => [
  'HEAD',
  ...git(dir, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean),
];

/** Every log, one character per byte: the files themselves, or what git reads from the stack. */
const logsOf = (dir: string, backend: Backend): Readonly<Record<string, string>> => {
  if (backend === 'reftable') {
    return Object.fromEntries(refsOf(dir).map((ref) => [ref, reflogOf(dir, ref)]));
  }
  const logs = path.join(dir, '.git', 'logs');
  return Object.fromEntries(
    filesUnder(logs, '').map((name) => [name, readFileSync(path.join(logs, name), 'latin1')]),
  );
};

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

interface Row {
  readonly label: string;
  /** The row passes a raw byte through a shell. */
  readonly shell?: true;
  readonly seed: (dir: string) => void;
  readonly theirs: (dir: string) => void;
  readonly ours: (repo: Repository, dir: string) => Promise<unknown>;
}

const runRow = async (
  backend: Backend,
  row: Row,
): Promise<{ readonly theirs: string; readonly ours: string }> => {
  const theirs = initRepo(backend);
  row.seed(theirs);
  const ours = `${theirs}-ts`;
  cpSync(theirs, ours, { recursive: true });
  row.theirs(theirs);
  await withRepository(ours, (repo) => row.ours(repo, ours));
  return { theirs, ours };
};

const runnable = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> =>
  rows.filter((row) => POSIX || row.shell !== true);

const moveSide =
  (reflogMessage: string): Row['ours'] =>
  (repo, dir) =>
    repo.primitives.updateRef('refs/heads/side' as RefName, idOf(dir, 'main'), { reflogMessage });

/** `git update-ref -m` with `octal` as `printf` reads it, against `updateRef` with `message`. */
const updateRefRow = (label: string, octal: string, message: string): Row => ({
  label,
  shell: true,
  seed: seedHistory,
  theirs: (dir) => shell(dir, `git update-ref -m "$(printf '${octal}')" refs/heads/side main`),
  ours: moveSide(message),
});

const commitRow = (label: string, bytes: string, message: string): Row => ({
  label,
  seed: seedHistory,
  theirs: (dir) => commitBytes(dir, bytes),
  ours: (repo) => repo.commit({ message, allowEmpty: true }),
});

const WRITERS: ReadonlyArray<Row> = [
  {
    label: 'a cherry-pick of a raw commit',
    seed: seedHistory,
    theirs: (dir) => git(dir, 'cherry-pick', 'side'),
    ours: (repo) => repo.cherryPick.run({ commits: ['side'] }),
  },
  commitRow('a commit whose message holds a raw byte', 'arg\xE9', 'arg\uDCE9'),
  {
    label: 'a revert of a raw commit',
    seed: seedHistory,
    theirs: (dir) => git(dir, 'revert', '--no-edit', 'HEAD'),
    ours: (repo) => repo.revert.run({ commits: ['HEAD'] }),
  },
  updateRefRow('a ref update whose message holds a raw byte', 'upd\\351', 'upd\uDCE9'),
  {
    label: 'a stash push on a raw commit',
    seed: seedDirty,
    theirs: (dir) => git(dir, 'stash', 'push', '-q'),
    ours: (repo) => repo.stash.push(),
  },
  {
    label: 'a stash push whose message holds a raw byte',
    shell: true,
    seed: seedDirty,
    theirs: (dir) => shell(dir, `git stash push -q -m "$(printf 'st\\351')"`),
    ours: (repo) => repo.stash.push({ message: 'st\uDCE9' }),
  },
  {
    label: 'a rebase of a raw commit',
    seed: (dir) => {
      seedHistory(dir);
      git(dir, 'checkout', '-q', 'side');
    },
    theirs: (dir) => git(dir, 'rebase', '-q', 'main'),
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
];

type Command = Pick<Row, 'theirs' | 'ours'>;

const DELETE_IN_HEAD: Command = {
  theirs: (dir) => git(dir, 'reflog', 'delete', 'HEAD@{1}'),
  ours: (repo) => repo.reflog({ action: 'delete', ref: 'HEAD', index: 1 }),
};

const DELETE_IN_SIDE: Command = {
  theirs: (dir) => git(dir, 'reflog', 'delete', 'side@{0}'),
  ours: (repo) => repo.reflog({ action: 'delete', ref: 'side', index: 0 }),
};

const EXPIRE_NOTHING: Command = {
  theirs: (dir) =>
    git(dir, 'reflog', 'expire', '--expire=never', '--expire-unreachable=never', '--all'),
  ours: (repo) =>
    repo.reflog({ action: 'expire', all: true, expire: 'never', expireUnreachable: 'never' }),
};

const DROP_STASH: Command = {
  theirs: (dir) => git(dir, 'stash', 'drop', '-q', 'stash@{1}'),
  ours: (repo) => repo.stash.drop({ index: 1 }),
};

const RENAME_BRANCH: Command = {
  theirs: (dir) => git(dir, 'branch', '-m', 'side', 'moved'),
  ours: (repo) => repo.branch.rename({ from: 'side', to: 'moved' }),
};

const RENAME_REMOTE: Command = {
  theirs: (dir) => git(dir, 'remote', 'rename', 'origin', 'up'),
  ours: (repo) => repo.remote.rename({ from: 'origin', to: 'up' }),
};

/** `assignment` sets one committer variable of the entry the delete copies. */
const committerRow = (label: string, assignment: string): Row => ({
  label: `a reflog delete beside an entry with ${label}`,
  shell: true,
  seed: (dir) => {
    seedHistory(dir);
    shell(dir, `${assignment} git update-ref -m one refs/heads/side main`);
    git(dir, 'update-ref', '-m', 'two', 'refs/heads/side', 'main~1');
  },
  ...DELETE_IN_SIDE,
});

const REWRITERS: ReadonlyArray<Row> = [
  { label: 'a reflog delete in a raw log', seed: seedLogs, ...DELETE_IN_HEAD },
  { label: 'a reflog expire that drops nothing', seed: seedLogs, ...EXPIRE_NOTHING },
  { label: 'a stash drop in a raw stack', seed: seedLogs, ...DROP_STASH },
  { label: 'a rename of a branch with a raw log', seed: seedLogs, ...RENAME_BRANCH },
  {
    label: 'a rename of a remote with a raw log',
    shell: true,
    seed: (dir) => {
      seedLogs(dir);
      git(dir, 'remote', 'add', 'origin', '.');
      const message = `"$(printf 'f\\351')"`;
      shell(dir, `git update-ref --create-reflog -m ${message} refs/remotes/origin/main side`);
    },
    ...RENAME_REMOTE,
  },
  {
    label: 'a reflog delete beside an entry whose committer is raw',
    shell: true,
    seed: (dir) => {
      seedHistory(dir);
      const name = `GIT_COMMITTER_NAME="$(printf 'J\\351')"`;
      const email = `GIT_COMMITTER_EMAIL="$(printf 'a\\351@x')"`;
      shell(dir, `${name} ${email} git update-ref -m one refs/heads/side main`);
      git(dir, 'update-ref', '-m', 'two', 'refs/heads/side', 'main~1');
    },
    ...DELETE_IN_SIDE,
  },
  committerRow('a name that holds a TAB', `GIT_COMMITTER_NAME="$(printf 'J\\tX')"`),
  committerRow('an email that holds a TAB', `GIT_COMMITTER_EMAIL="$(printf 'a\\t@x')"`),
  committerRow('a time of zero', "GIT_COMMITTER_DATE='@0 +0000'"),
  committerRow('a time past 32 bits', "GIT_COMMITTER_DATE='@4300000000 +0000'"),
  committerRow('a time past 35 bits', "GIT_COMMITTER_DATE='@40000000000 +0000'"),
];

const FOLDED: ReadonlyArray<Row> = [
  updateRefRow('a message with a run of spaces and a tab', 'a  b\\tc', 'a  b\tc'),
  updateRefRow('a message between a vertical tab and a form feed', '\\013a\\014', '\u000Ba\u000C'),
  updateRefRow('a message ending in U+00A0', 'n\\302\\240', 'n\u00A0'),
  updateRefRow('a message ending in U+3000', 'i\\343\\200\\200', 'i\u3000'),
  updateRefRow('a message starting with U+FEFF', '\\357\\273\\277b', '\uFEFFb'),
  updateRefRow(
    'a message with spaces and line breaks',
    '  lead\\r\\n\\ntrail \\t ',
    '  lead\r\n\ntrail \t ',
  ),
  commitRow('a commit whose subject holds a run of spaces and a tab', 'a  b\tc', 'a  b\tc'),
];

const copiedRow = (label: string, octal: string): Row => ({
  label,
  shell: true,
  seed: (dir) => {
    seedHistory(dir);
    shell(dir, `git update-ref -m "$(printf '${octal}')" refs/heads/side main`);
    git(dir, 'update-ref', '-m', 'last', 'refs/heads/side', 'main~1');
  },
  ...DELETE_IN_SIDE,
});

const COPIED: ReadonlyArray<Row> = [
  copiedRow('a reflog delete beside an entry ending in U+00A0', 'n\\302\\240'),
  copiedRow('a reflog delete beside an entry starting with U+FEFF', '\\357\\273\\277b'),
];

const longRow = (label: string, message: string): Row => ({
  label,
  seed: seedHistory,
  theirs: (dir) => git(dir, 'update-ref', '-m', message, 'refs/heads/side', 'main'),
  ours: moveSide(message),
});

const LONG: ReadonlyArray<Row> = [
  longRow('a message cut between two characters', 'x'.repeat(2040) + '\u00E9'.repeat(20)),
  longRow('a message cut inside a character', 'x'.repeat(2041) + '\u00E9'.repeat(20)),
  longRow('a message of 2,048 bytes', 'x'.repeat(2048)),
  longRow('a message of 2,049 bytes', 'x'.repeat(2049)),
  longRow('a message whose folded space is byte 2,048', `${'x'.repeat(2047)}  yy`),
];

const FILE_HEADER_LENGTH = 24;
const FOOTER_LENGTH = 68;
const LOG_POSITION_AT = FILE_HEADER_LENGTH + 24;

const tablesOf = (dir: string): ReadonlyArray<string> =>
  readFileSync(path.join(dir, '.git/reftable/tables.list'), 'utf8').trim().split('\n');

/** The tables git gives a `log_position` of 0 although their first block is a log block. */
const logsOnlyTables = (dir: string): ReadonlyArray<string> =>
  tablesOf(dir).filter((name) => {
    const bytes = readFileSync(path.join(dir, '.git/reftable', name));
    const position = bytes.readBigUInt64BE(bytes.length - FOOTER_LENGTH + LOG_POSITION_AT);
    return bytes[FILE_HEADER_LENGTH] === 'g'.charCodeAt(0) && position === 0n;
  });

/** Runs git without its automatic compaction, so each command leaves the tables it wrote. */
const gitUnfolded = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], {
    env: { ...DATED_ENV, GIT_TEST_REFTABLE_AUTOCOMPACTION: 'false' },
  });

/** `build`, then the proof that the stack it leaves has a table of logs only. */
const withLogsOnlyTable =
  (build: (dir: string) => void): Row['seed'] =>
  (dir) => {
    build(dir);
    expect(logsOnlyTables(dir)).not.toEqual([]);
  };

/** Three ASCII entries or more in the logs of side, main, HEAD and origin/main, and in refs/stash. */
const seedPlainLogs = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  for (const message of ['s1', 's2']) commitAll(dir, message);
  git(dir, 'checkout', '-q', 'main');
  for (const message of ['m1', 'm2']) commitAll(dir, message);
  git(dir, 'remote', 'add', 'origin', '.');
  for (const rev of ['side~2', 'side~1', 'side']) {
    git(dir, 'update-ref', '--create-reflog', '-m', rev, 'refs/remotes/origin/main', rev);
  }
  for (const content of ['1\n', '2\n', '3\n']) {
    write(dir, 'c', content);
    git(dir, 'stash', 'push', '-q');
  }
};

/** A delete of `entry` by git writes a table that holds the records of that log and no ref. */
const entryDeleted = (entry: string): Row['seed'] =>
  withLogsOnlyTable((dir) => {
    seedPlainLogs(dir);
    gitUnfolded(dir, 'reflog', 'delete', '--rewrite', entry);
  });

/** The `reset` of a stash push moves no ref the second time: it writes a log entry of HEAD alone. */
const stashTwice = (dir: string): void => {
  for (const content of ['1\n', '2\n']) {
    write(dir, 'c', content);
    gitUnfolded(dir, 'stash', 'push', '-q');
  }
};

const stashedTwice = withLogsOnlyTable((dir) => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  stashTwice(dir);
});

const LOGS_ONLY: ReadonlyArray<Row> = [
  {
    label: 'a reflog delete in HEAD',
    seed: entryDeleted('HEAD@{4}'),
    ...DELETE_IN_HEAD,
  },
  {
    label: 'a reflog delete in a branch',
    seed: entryDeleted('side@{1}'),
    ...DELETE_IN_SIDE,
  },
  {
    label: 'a reflog expire that drops nothing',
    seed: entryDeleted('HEAD@{4}'),
    ...EXPIRE_NOTHING,
  },
  {
    label: 'a stash drop',
    seed: entryDeleted('stash@{1}'),
    ...DROP_STASH,
  },
  {
    label: 'a rename of a branch',
    seed: entryDeleted('side@{1}'),
    ...RENAME_BRANCH,
  },
  {
    label: 'a rename of a remote',
    seed: entryDeleted('origin/main@{1}'),
    ...RENAME_REMOTE,
  },
  {
    label: 'a reflog expire in another log',
    seed: stashedTwice,
    theirs: (dir) =>
      git(
        dir,
        'reflog',
        'expire',
        '--expire=never',
        '--expire-unreachable=never',
        'refs/heads/main',
      ),
    ours: (repo) =>
      repo.reflog({
        action: 'expire',
        ref: 'refs/heads/main',
        expire: 'never',
        expireUnreachable: 'never',
      }),
  },
];

/** `build`, then many small tables, one of them of logs only. */
const inManyTables = (build: (dir: string) => void): Row['seed'] =>
  withLogsOnlyTable((dir) => {
    build(dir);
    stashTwice(dir);
    for (const name of ['b1', 'b2', 'b3', 'b4']) gitUnfolded(dir, 'branch', name);
  });

/** Seeds whose stack a run of commits by tsgit compacts. */
const COMPACTED: ReadonlyArray<Pick<Row, 'label' | 'seed'>> = [
  { label: 'ASCII logs', seed: inManyTables(seedPlainLogs) },
  { label: 'raw bytes in its logs', seed: inManyTables(seedLogs) },
];

/** `reflog show` by tsgit, spelt as `reflogOf` spells git's. */
const shownBy = async (dir: string, ref: string): Promise<string> => {
  const shown = await withRepository(dir, (repo) => repo.reflog({ ref }));
  const lines = (shown.kind === 'show' ? shown.entries : []).map(({ entry }) => {
    const { name, email, timestamp, timezoneOffset } = entry.identity;
    const when = `${ref}@{${timestamp} ${timezoneOffset}}`;
    return [entry.newId, when, name, email, entry.message].join('\0');
  });
  return latin1(encodeEscaped(lines.map((line) => `${line}\n`).join('')));
};

const stashListOf = (dir: string): string =>
  latin1(runGitBytes(['-C', dir, 'stash', 'list', '--format=%gs']));

const stashesListedBy = async (dir: string): Promise<string> => {
  const { entries } = await withRepository(dir, (repo) => repo.stash.list());
  return latin1(encodeEscaped(entries.map(({ message }) => `${message}\n`).join('')));
};

describe.skipIf(!GIT_AVAILABLE)('integration — reflog text that is not UTF-8 against git', () => {
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe.each(BACKENDS)('Given a repository on the %s backend', (backend) => {
    describe.each(runnable([...WRITERS, ...REWRITERS, ...FOLDED, ...COPIED, ...LONG]))(
      'When git and tsgit each run $label',
      (row) => {
        it(
          'Then tsgit leaves the logs git leaves',
          async () => {
            // Arrange
            const sut = runRow;

            // Act
            const { ours, theirs } = await sut(backend, row);

            // Assert
            expect(logsOf(ours, backend)).toEqual(logsOf(theirs, backend));
          },
          ROW_TIMEOUT,
        );
      },
    );

    describe('When tsgit shows a raw log git wrote', () => {
      it('Then the ids, times, names, emails and messages give back the bytes git prints', async () => {
        // Arrange
        const dir = initRepo(backend);
        seedLogs(dir);
        const sut = shownBy;

        // Act
        const result = await sut(dir, 'HEAD');

        // Assert
        expect(result).toBe(reflogOf(dir, 'HEAD'));
      });
    });

    describe('When tsgit lists a raw stash stack git wrote', () => {
      it('Then the messages give back the bytes git prints', async () => {
        // Arrange
        const dir = initRepo(backend);
        seedLogs(dir);
        const sut = stashesListedBy;

        // Act
        const result = await sut(dir);

        // Assert
        expect(result).toBe(stashListOf(dir));
      });
    });
  });

  describe('Given a reftable stack in which one table holds logs only', () => {
    describe.each(LOGS_ONLY)('When git and tsgit each run $label', (row) => {
      it(
        'Then tsgit leaves the logs git leaves',
        async () => {
          // Arrange
          const sut = runRow;

          // Act
          const { ours, theirs } = await sut('reftable', row);

          // Assert
          expect(logsOf(ours, 'reftable')).toEqual(logsOf(theirs, 'reftable'));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit shows the log that table adds an entry to', () => {
      it('Then it lists the entries git lists', async () => {
        // Arrange
        const dir = initRepo('reftable');
        stashedTwice(dir);
        const sut = shownBy;

        // Act
        const result = await sut(dir, 'HEAD');

        // Assert
        expect(result).toBe(reflogOf(dir, 'HEAD'));
      });
    });

    describe('When tsgit lists a stash stack git took an entry out of', () => {
      it('Then it lists the stashes git lists', async () => {
        // Arrange
        const dir = initRepo('reftable');
        entryDeleted('stash@{1}')(dir);
        const sut = stashesListedBy;

        // Act
        const result = await sut(dir);

        // Assert
        expect(result).toBe(stashListOf(dir));
      });
    });

    describe('When tsgit checks the repository', () => {
      it('Then it reports no damaged table', async () => {
        // Arrange
        const dir = initRepo('reftable');
        stashedTwice(dir);
        const sut = withRepository;

        // Act
        const result = await sut(dir, (repo) => repo.fsck());

        // Assert
        expect(JSON.stringify(result)).not.toContain('badReftableTable');
      });
    });
  });

  describe.skipIf(!POSIX)('Given git left a branch whose name is not UTF-8', () => {
    describe('When tsgit is asked for the previous checkout', () => {
      it.each([
        { label: 'ending in a lone byte', octal: 'caf\\351', name: 'caf\uDCE9' },
        { label: 'cut inside a character', octal: 'caf\\342\\202', name: 'caf\uDCE2\uDC82' },
      ])(
        'Then a name $label resolves to the branch and deletes it',
        async ({ octal, name: listed }) => {
          // Arrange
          const dir = initRepo('reftable');
          seedHistory(dir);
          const name = `"$(printf '${octal}')"`;
          shell(dir, `git checkout -q -b ${name} && git checkout -q main`);
          const sut = withRepository;

          // Act
          const result = await sut(dir, async (repo) => ({
            listed: (await repo.branch.list()).branches.map((branch) => branch.name),
            deleted: await repo.branch.delete({ name: '@{-1}' }),
          }));

          // Assert
          expect(result.listed).toContain(`refs/heads/${listed}`);
          expect(result.deleted.name).toBe(`refs/heads/${listed}`);
          expect(latin1(runGitBytes(['-C', dir, 'for-each-ref', 'refs/heads/']))).not.toContain(
            'refs/heads/caf',
          );
        },
      );
    });
  });

  describe.each(COMPACTED)('Given a reftable stack of many tables with $label', ({ seed }) => {
    describe('When twelve commits by tsgit compact the stack', () => {
      it('Then every entry git wrote is kept', async () => {
        // Arrange
        const dir = initRepo('reftable');
        seed(dir);
        const refs = ['refs/heads/side', 'refs/stash', 'HEAD'];
        const tablesBefore = tablesOf(dir);
        const logsBefore = refs.map((ref) => reflogOf(dir, ref));
        const sut = withRepository;

        // Act
        await sut(dir, async (repo) => {
          for (let index = 0; index < 12; index += 1) {
            await repo.commit({ message: `c${index}`, allowEmpty: true });
          }
        });

        // Assert
        expect(tablesOf(dir).length).toBeLessThan(tablesBefore.length);
        expect(tablesOf(dir)).not.toContain(tablesBefore[0]);
        expect(logsOnlyTables(dir)).toEqual([]);
        for (const [index, before] of logsBefore.entries()) {
          expect(reflogOf(dir, refs[index] as string).endsWith(before)).toBe(true);
        }
      });
    });
  });
});
