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

const BACKENDS: ReadonlyArray<Backend> = ['files'];
const POSIX = process.platform !== 'win32';
const EPOCH_MILLIS = 1_700_000_000_000;
const ROW_TIMEOUT = 60_000;
const PERSON = 'A <a@x> 1700000000 +0000';
const LOG_FORMAT = '--format=%H%x00%gn%x00%ge%x00%gs';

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
  latin1(runGitBytes(['-C', dir, 'reflog', 'show', LOG_FORMAT, ref]));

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
];

/** `reflog show` by tsgit, spelt as `reflogOf` spells git's. */
const shownBy = async (dir: string, ref: string): Promise<string> => {
  const shown = await withRepository(dir, (repo) => repo.reflog({ ref }));
  const lines = (shown.kind === 'show' ? shown.entries : []).map(({ entry }) =>
    [entry.newId, entry.identity.name, entry.identity.email, entry.message].join('\0'),
  );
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
    describe.each(runnable([...WRITERS, ...REWRITERS]))(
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
      it('Then the ids, names, emails and messages give back the bytes git prints', async () => {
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
});
