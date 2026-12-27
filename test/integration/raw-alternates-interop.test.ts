/**
 * Cross-tool interop — an alternate object store at a path holding a byte that is not UTF-8.
 *
 * Every borrower is cloned by real git from a repository under `p\xE9`. A real repository under
 * `p` + U+FFFD sits beside it with other objects, so opening the replaced path would show.
 *
 * @proves
 *   surface:        packfile
 *   bucket:         cross-tool-interop
 *   unique:         log, cat-file, gc and fsck reach the objects of a raw alternate as git does, and never those of the replaced path
 *   interopSurface: packfile
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FsckFinding } from '../../src/application/commands/fsck.js';
import { TsgitError } from '../../src/domain/error.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import { unquoteCStyle } from '../../src/domain/storage/alternates.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  GIT_SPAWN_TIMEOUT_MS,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { commitAll, DATED_ENV, git, text, write } from './rebase-patch-fixtures.js';
import { trackedRepositories } from './repository-lifecycle.js';

const LINUX = process.platform === 'linux';
const POSIX = process.platform !== 'win32';
const ROW_TIMEOUT = 60_000;
/** Node cannot pass a raw byte in `argv`; a shell can. */
const RAW_DONOR = `"$(printf 'p\\351')"`;
const RAW_MIDDLE = `"$(printf 'q\\351')"`;
const REPLACED_DONOR = 'p\uFFFD';
const ALTERNATE_LINE = 'alternate: ';
const LOOSE_FAN = /^[0-9a-f]{2}$/;

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-alternates-')));
const openTracked = trackedRepositories();
let made = 0;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Runs `script` in the site: the directory that holds the donors and their borrowers. */
const shell = (script: string): string => {
  const result = spawnSync('sh', ['-ec', script], {
    cwd: root,
    env: DATED_ENV,
    encoding: 'utf8',
    timeout: GIT_SPAWN_TIMEOUT_MS,
  });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  return result.stdout.trim();
};

const listFileOf = (dir: string): string => path.join(dir, '.git/objects/info/alternates');

const freshName = (): string => {
  made += 1;
  return `clone-${made}`;
};

const cloneOf = (donorWord: string): string => {
  const name = freshName();
  shell(`git clone -q -s ${donorWord} ${name}`);
  return path.join(root, name);
};

/** A borrower of the raw donor whose list is `entry`, a Latin-1 string: one byte per character. */
const listing = (entry: string) => (): string => {
  const dir = cloneOf(RAW_DONOR);
  writeFileSync(listFileOf(dir), text(`${entry}\n`));
  return dir;
};

interface Borrower {
  readonly form: string;
  readonly build: () => string;
}

const BORROWERS: ReadonlyArray<Borrower> = [
  { form: 'the entry git clone -s wrote', build: () => cloneOf(RAW_DONOR) },
  { form: 'a nested alternate', build: () => cloneOf(RAW_MIDDLE) },
  { form: 'a relative entry', build: listing('../../../p\xe9/.git/objects') },
  { form: 'a quoted entry', build: listing(`"${root}/p\\351/.git/objects"`) },
  { form: 'a quoted relative entry', build: listing('"../../../p\\351/.git/objects"') },
];

/** The alternates git lists for `dir`, by their bytes. */
const gitAlternatesOf = (dir: string): ReadonlyArray<string> =>
  git(dir, 'count-objects', '-v')
    .split('\n')
    .filter((line) => line.startsWith(ALTERNATE_LINE))
    .map((line) => Buffer.from(line.slice(ALTERNATE_LINE.length)))
    .map((name) => unquoteCStyle(name, 0)?.value ?? name)
    .map((name) => Buffer.from(name).toString('latin1'));

const looseOids = (objects: string): ReadonlyArray<string> =>
  readdirSync(objects)
    .filter((name) => LOOSE_FAN.test(name))
    .flatMap((fan) => readdirSync(path.join(objects, fan)).map((rest) => `${fan}${rest}`));

const packedOids = (objects: string): ReadonlyArray<string> =>
  readdirSync(path.join(objects, 'pack'))
    .filter((name) => name.endsWith('.idx'))
    .flatMap((name) =>
      runGit(['show-index'], { input: readFileSync(path.join(objects, 'pack', name)) })
        .trim()
        .split('\n')
        .map((line) => line.split(' ')[1] as string),
    );

/** What `dir` itself holds, and what git makes of it with its alternates. */
const stateOf = (dir: string) => {
  const objects = path.join(dir, '.git/objects');
  const fsck = tryRunGitWithExit(['-C', dir, 'fsck', '--no-progress']);
  return {
    loose: [...looseOids(objects)].sort(),
    packed: [...packedOids(objects)].sort(),
    list: readFileSync(listFileOf(dir), 'latin1'),
    history: git(dir, 'log', '--format=%H'),
    fsck: { exitCode: fsck.exitCode, stdout: fsck.stdout, stderr: fsck.stderr },
  };
};

/**
 * What git's fsck prints for `dir`, root and unreachable objects included: `--unreachable` takes
 * the place of the dangling lines, so git runs twice.
 */
const gitFsckOf = (dir: string) => {
  const runs = [[], ['--root', '--unreachable']].map((flags) =>
    tryRunGitWithExit(['-C', dir, 'fsck', '--no-progress', ...flags]),
  );
  return {
    exitCodes: runs.map((run) => run.exitCode),
    stderr: runs.map((run) => run.stderr).join(''),
    lines: runs.flatMap((run) => run.stdout.split('\n').filter(Boolean)).sort(),
  };
};

/** The line git prints for `finding`; a finding this suite does not expect shows as its data. */
const fsckLine = (finding: FsckFinding): string => {
  if (finding.type === 'root') return `root ${finding.id}`;
  if (finding.type === 'dangling' || finding.type === 'unreachable') {
    return `${finding.type} ${finding.objectType} ${finding.id}`;
  }
  return JSON.stringify(finding);
};

/** What `repo` throws when it reads `id`. */
const refusalOf = async (repo: Repository, id: string): Promise<unknown> => {
  try {
    await repo.primitives.readObject(id as ObjectId);
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
  return expect.unreachable();
};

/** The names of every file below the donors, by their bytes. */
const donorFiles = (): string =>
  shell(`LC_ALL=C find p* q* -type f | LC_ALL=C sort | od -An -v -c`);

describe.skipIf(!GIT_AVAILABLE || !LINUX)('raw alternates interop', () => {
  let sharedBlob: string;
  let danglingBlob: string;
  let replacedOnly: ReadonlyArray<string>;

  beforeAll(() => {
    danglingBlob = shell(`
      git init -q -b main ${RAW_DONOR}
      cd ${RAW_DONOR}
      echo one > f; git add f; git commit -q -m one
      echo two > f; git add f; git commit -q -m two
      git gc -q
      echo three > f; git add f; git commit -q -m three
      echo unreachable | git hash-object -w --stdin
    `);
    sharedBlob = shell(`git -C ${RAW_DONOR} rev-parse HEAD:f`);
    shell(`
      git clone -q -s ${RAW_DONOR} ${RAW_MIDDLE}
      cd ${RAW_MIDDLE}
      echo middle > m; git add m; git commit -q -m middle
    `);
    const replaced = path.join(root, REPLACED_DONOR);
    runGit(['init', '-q', '-b', 'main', replaced]);
    write(replaced, 'other', 'other\n');
    commitAll(replaced, 'other');
    replacedOnly = ['HEAD', 'HEAD^{tree}', 'HEAD:other'].map((rev) =>
      git(replaced, 'rev-parse', rev).trim(),
    );
  }, ROW_TIMEOUT);

  describe('Given a borrower of a repository whose path is not UTF-8', () => {
    describe('When its history is read', () => {
      it.each(BORROWERS)(
        "Then through $form it is git's",
        async ({ build }) => {
          // Arrange
          const dir = build();
          const expected = git(dir, 'log', '--format=%H').trim().split('\n');
          const repo = await openTracked({ cwd: dir });
          const sut = repo.log;

          // Act
          const result = await sut();

          // Assert
          expect(result.map((entry) => entry.id)).toEqual(expected);
          expect(expected.length).toBeGreaterThan(2);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When the object stores are listed', () => {
      it.each(BORROWERS)(
        "Then through $form they are the bytes of git's",
        async ({ build }) => {
          // Arrange
          const dir = build();
          const expected = gitAlternatesOf(dir);
          const repo = await openTracked({ cwd: dir });
          const sut = repo.primitives.objectSources;

          // Act
          const result = await sut();

          // Assert
          const alternates = result.sources.filter((source) => !source.local);
          expect(alternates.map((source) => Buffer.from(encodeEscaped(source.objectsDir)))).toEqual(
            expected.map(text),
          );
          expect(expected.at(-1)).toBe(`${root}/p\xe9/.git/objects`);
          expect(result.unusable).toEqual([]);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When an object of the alternate is read', () => {
      it.each(BORROWERS)(
        "Then through $form its content is git's",
        async ({ build }) => {
          // Arrange
          const dir = build();
          const expected = git(dir, 'cat-file', 'blob', sharedBlob);
          const repo = await openTracked({ cwd: dir });
          const sut = repo.catFile;

          // Act
          const result = await sut({ ids: [sharedBlob as ObjectId] });

          // Assert
          expect(result.entries).toHaveLength(1);
          expect(result.entries[0]).toMatchObject({
            ok: true,
            object: { type: 'blob', content: new TextEncoder().encode(expected) },
          });
        },
        ROW_TIMEOUT,
      );
    });

    describe('When an object that only the repository at the replaced path holds is read', () => {
      it.each(BORROWERS)(
        'Then through $form neither tool finds it',
        async ({ build }) => {
          // Arrange
          const dir = build();
          const repo = await openTracked({ cwd: dir });
          const sut = refusalOf;

          // Act
          const result = await Promise.all(replacedOnly.map((id) => sut(repo, id)));

          // Assert
          expect(result).toEqual(replacedOnly.map((id) => ({ code: 'OBJECT_NOT_FOUND', id })));
          expect(
            replacedOnly.map((id) => tryRunGitWithExit(['-C', dir, 'cat-file', '-e', id]).exitCode),
          ).toEqual([1, 1, 1]);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When gc runs on twin copies', () => {
      it.each(BORROWERS)(
        'Then through $form it keeps what git keeps and leaves the donors as they were',
        async ({ build }) => {
          // Arrange
          const theirs = build();
          write(theirs, 'local', 'local\n');
          commitAll(theirs, 'local');
          write(theirs, 'local', 'abandoned\n');
          commitAll(theirs, 'abandoned');
          git(theirs, 'reset', '-q', '--hard', 'HEAD~1');
          git(theirs, 'reflog', 'expire', '--expire=all', '--all');
          const ours = path.join(root, freshName());
          cpSync(theirs, ours, { recursive: true, preserveTimestamps: true });
          const donors = donorFiles();
          git(theirs, 'gc', '-q');
          const repo = await openTracked({ cwd: ours });
          const sut = repo.maintenance;

          // Act
          const result = await sut({ tasks: ['gc'] });

          // Assert
          expect(result.tasksFailed).toEqual([]);
          expect(stateOf(ours)).toEqual(stateOf(theirs));
          expect(donorFiles()).toBe(donors);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When fsck runs', () => {
      it.each(BORROWERS)(
        "Then through $form its verdict and its findings are git's",
        async ({ build }) => {
          // Arrange
          const dir = build();
          const theirs = gitFsckOf(dir);
          const repo = await openTracked({ cwd: dir });
          const sut = repo.fsck;

          // Act
          const result = await sut();

          // Assert
          expect(theirs).toMatchObject({ exitCodes: [0, 0], stderr: '' });
          expect(result.exitCode).toBe(0);
          expect(result.findings.map(fsckLine).sort()).toEqual(theirs.lines);
          expect(theirs.lines).toContain(`dangling blob ${danglingBlob}`);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('alternates interop — a byte order mark', () => {
  describe('Given an entry that opens with a byte order mark, and a store at each spelling', () => {
    describe('When the object stores are listed', () => {
      it(
        'Then both tools open the one whose name holds the mark',
        async () => {
          // Arrange
          const stores = ['marked', 'bare'].map((name) => {
            const store = path.join(root, name);
            runGit(['init', '-q', '--bare', store]);
            return path.join(store, 'objects');
          });
          const dir = path.join(root, freshName());
          runGit(['init', '-q', dir]);
          const objects = path.join(dir, '.git/objects');
          symlinkSync(stores[0] as string, path.join(objects, '\uFEFFstore'));
          symlinkSync(stores[1] as string, path.join(objects, 'store'));
          write(dir, '.git/objects/info/alternates', '\uFEFFstore\n');
          const repo = await openTracked({ cwd: dir });
          const sut = repo.primitives.objectSources;

          // Act
          const result = await sut();

          // Assert
          expect(existsSync(stores[1] as string)).toBe(true);
          expect(gitAlternatesOf(dir)).toEqual([stores[0]]);
          expect(result.sources.map((source) => source.objectsDir)).toEqual([objects, stores[0]]);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
