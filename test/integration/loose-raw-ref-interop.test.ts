/**
 * Cross-tool interop — loose ref files whose name holds a byte that is not UTF-8.
 *
 * @proves
 *   surface:        branch
 *   bucket:         cross-tool-interop
 *   unique:         on a host that names the byte, each ref command leaves the refs, logs and files git leaves, and gc keeps what a raw loose ref reaches
 *   interopSurface: branch, looseRef, reflog
 */
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { getRefStore } from '../../src/application/primitives/ref-store.js';
import type { TsgitError, TsgitErrorData } from '../../src/domain/error.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS, runGit, runGitBytes } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

const POSIX = process.platform !== 'win32';
const ROW_TIMEOUT = 60_000;
const EPOCH_MILLIS = 1_700_000_000_000;

const RAW = 'caf\uDCE9';
const RAW_LOW = 'caf\uDCE8';
const NESTED = 'd\uDCE9/n\uDCE8/x';

const refNamed = (branch: string): RefName => `refs/heads/${branch}` as RefName;

/** Node cannot pass a raw byte in `argv`; a shell can. `$f` is the name of U+FFFD itself. */
const NAMES = [
  `e=$(printf 'caf\\351')`,
  `l=$(printf 'caf\\350')`,
  `f=$(printf 'caf\\357\\277\\275')`,
  `d=$(printf 'd\\351')`,
  `n=$(printf 'n\\350')`,
  `w=$(printf 'w\\351')`,
].join('; ');

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-loose-raw-ref-')));
let made = 0;

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

/** git's exit code for `script`, run in `dir`. */
const exitOf = (dir: string, script: string): number | null =>
  spawnSync('sh', ['-c', `${NAMES}; ${script}`], {
    cwd: dir,
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  }).status;

/** `script`, run in `dir`; it must succeed. */
const shell = (dir: string, script: string): void => {
  expect(exitOf(dir, `set -e; ${script}`)).toBe(0);
};

/** An empty repository alone in its directory, with room for a worktree beside it. */
const initRepo = (): string => {
  made += 1;
  const dir = path.join(root, `r${made}`, 'repo');
  runGit(['init', '-q', '-b', 'main', '--ref-format=files', dir], { env: DATED_ENV });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  git(dir, 'config', 'gc.auto', '0');
  return dir;
};

/** main at two commits; `caf\xE8` at the first, `caf\xE9` and other at the second. */
const seedBranches = (script: string): string => {
  const dir = initRepo();
  write(dir, 'c', 'one\n');
  commitAll(dir, 'one');
  write(dir, 'c', 'two\n');
  commitAll(dir, 'two');
  shell(dir, 'git branch "$l" HEAD~1; git branch "$e"; git branch other');
  shell(dir, script);
  return dir;
};

/** Under the clock of the fixtures, so both tools write the same commits and log lines. */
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

/** What a ref command does not own: objects, indexes, and what the template wrote. */
const NOT_COMPARED = /^(?:objects|hooks|info)\/|(?:^|\/)index$|^(?:description|COMMIT_EDITMSG)$/;

const contentOf = (dir: string, file: Buffer, isLink: boolean): string =>
  latin1(isLink ? readlinkSync(file, 'buffer') : readFileSync(file)).replaceAll(
    path.dirname(dir),
    '<site>',
  );

/** Every file, link and directory of `.git` by its bytes, one Latin-1 character each. */
const treeOf = (dir: string, below = Buffer.alloc(0)): ReadonlyArray<readonly [string, string]> =>
  readdirSync(Buffer.concat([Buffer.from(`${dir}/.git/`), below]), {
    withFileTypes: true,
    encoding: 'buffer',
  }).flatMap((entry) => {
    const relative = Buffer.concat([below, entry.name]);
    const name = latin1(relative);
    if (entry.isDirectory()) {
      return [
        [`${name}/`, ''] as const,
        ...treeOf(dir, Buffer.concat([relative, Buffer.from('/')])),
      ];
    }
    const file = Buffer.concat([Buffer.from(`${dir}/.git/`), relative]);
    return [[name, contentOf(dir, file, entry.isSymbolicLink())] as const];
  });

/** The files of `.git` a ref command owns, what git reads of the refs, and the work tree. */
const stateOf = (dir: string) => ({
  files: Object.fromEntries(treeOf(dir).filter(([name]) => !NOT_COMPARED.test(name))),
  refs: latin1(
    runGitBytes(['-C', dir, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)']),
  ),
  status: latin1(runGitBytes(['-C', dir, 'status', '--porcelain', '--branch', '-z'])),
  content: readFileSync(path.join(dir, 'c'), 'utf8'),
});

const idOf = (dir: string, rev: string): ObjectId =>
  git(dir, 'rev-parse', '--verify', rev).trim() as ObjectId;

/** Moves `name` to the first commit. */
const updates =
  (name: RefName, expected?: (dir: string) => ObjectId) => (repo: Repository, dir: string) =>
    repo.primitives.updateRef(name, idOf(dir, 'main~1'), {
      reflogMessage: 'move',
      ...(expected === undefined ? {} : { expected: expected(dir) }),
    });

interface Row {
  readonly label: string;
  /** Shell commands git runs in both repositories before the compared one. */
  readonly seed?: string;
  readonly theirs: string;
  readonly ours: (repo: Repository, dir: string) => Promise<unknown>;
}

const ROWS: ReadonlyArray<Row> = [
  {
    label: 'a pack of the refs',
    theirs: 'git pack-refs --all',
    ours: (repo) => repo.packRefs(),
  },
  {
    label: 'a pack of the refs, a stale value of it packed',
    seed: 'git pack-refs --all; git update-ref "refs/heads/$e" main~1',
    theirs: 'git pack-refs --all',
    ours: (repo) => repo.packRefs(),
  },
  {
    label: 'a pack of the refs, one below two raw directories',
    seed: 'git branch "$d/$n/x"',
    theirs: 'git pack-refs --all',
    ours: (repo) => repo.packRefs(),
  },
  {
    label: 'a branch created',
    theirs: 'git branch "t$d"',
    ours: (repo) => repo.branch.create({ name: 'td\uDCE9' }),
  },
  {
    label: 'a tag created',
    theirs: 'git tag "$e"',
    ours: (repo) => repo.tag.create({ name: RAW }),
  },
  {
    label: 'a branch created below two raw directories',
    theirs: 'git branch "$d/$n/x"',
    ours: (repo) => repo.branch.create({ name: NESTED }),
  },
  {
    label: 'a branch deleted',
    theirs: 'git branch -q -D "$e"',
    ours: (repo) => repo.branch.delete({ name: RAW }),
  },
  {
    label: 'a branch deleted, a value of it packed as well',
    seed: 'git pack-refs --all; git update-ref "refs/heads/$e" main~1',
    theirs: 'git branch -q -D "$e"',
    ours: (repo) => repo.branch.delete({ name: RAW }),
  },
  {
    label: 'the only branch below two raw directories deleted',
    seed: 'git branch "$d/$n/x"',
    theirs: 'git branch -q -D "$d/$n/x"',
    ours: (repo) => repo.branch.delete({ name: NESTED }),
  },
  {
    label: 'one of two branches below a raw directory deleted',
    seed: 'git branch "$d/$n/x"; git branch "$d/y"',
    theirs: 'git branch -q -D "$d/$n/x"',
    ours: (repo) => repo.branch.delete({ name: NESTED }),
  },
  {
    label: 'a rename to a plain name',
    theirs: 'git branch -m "$e" plain',
    ours: (repo) => repo.branch.rename({ from: RAW, to: 'plain' }),
  },
  {
    label: 'a rename to a name below it',
    theirs: 'git branch -m "$e" "$e/x"',
    ours: (repo) => repo.branch.rename({ from: RAW, to: `${RAW}/x` }),
  },
  {
    label: 'a forced rename onto it',
    theirs: 'git branch -M other "$l"',
    ours: (repo) => repo.branch.rename({ from: 'other', to: RAW_LOW, force: true }),
  },
  {
    label: 'a rename from a plain name',
    theirs: 'git branch -m other "$d/$n/x"',
    ours: (repo) => repo.branch.rename({ from: 'other', to: NESTED }),
  },
  {
    label: 'a rename of the branch checked out',
    theirs: 'git branch -m main "m$n"',
    ours: (repo) => repo.branch.rename({ from: 'main', to: 'mn\uDCE8' }),
  },
  {
    label: 'a commit with HEAD on it',
    seed: 'git checkout -q "$e"',
    theirs: 'git commit -q --allow-empty -m three',
    ours: (repo) => repo.commit({ message: 'three', allowEmpty: true }),
  },
  {
    label: 'a fast-forward merge with HEAD on it',
    seed: 'git checkout -q "$l"',
    theirs: 'git merge -q main',
    ours: (repo) => repo.merge.run({ rev: 'main' }),
  },
  {
    label: 'a fast-forward merge of it',
    seed: 'git reset -q --hard HEAD~1',
    theirs: 'git merge -q "$e"',
    ours: (repo) => repo.merge.run({ rev: RAW }),
  },
  {
    label: 'a rebase with HEAD on it',
    seed: 'git checkout -q "$l"; echo n > new; git add new; git commit -q -m side',
    theirs: 'git rebase -q main',
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
  {
    label: 'a rebase of it that stops',
    seed: 'git checkout -q "$l"; echo side > c; git commit -q -a -m side',
    theirs: '! git rebase main > /dev/null 2>&1',
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
  {
    label: 'a merge commit of it',
    seed: 'git checkout -q "$l"; echo n > new; git add new; git commit -q -m side',
    theirs: 'git merge -q --no-edit "$e"',
    ours: (repo) => repo.merge.run({ rev: RAW }),
  },
  {
    label: 'a stash with HEAD on it',
    seed: 'git checkout -q "$e"; echo dirty > c',
    theirs: 'git stash push -q',
    ours: (repo) => repo.stash.push(),
  },
  {
    label: 'a hard reset with HEAD on it',
    seed: 'git checkout -q "$e"',
    theirs: 'git reset -q --hard main~1',
    ours: (repo) => repo.reset({ mode: 'hard', rev: 'main~1' }),
  },
  {
    label: 'a checkout of it',
    theirs: 'git checkout -q "$l"',
    ours: (repo) => repo.checkout({ rev: RAW_LOW }),
  },
  {
    label: 'a checkout of it as the previous branch',
    seed: 'git checkout -q "$l"; git checkout -q main',
    theirs: 'git checkout -q -',
    ours: (repo) => repo.checkout({ rev: '-' }),
  },
  {
    label: 'an update through a symref to it',
    seed: 'git symbolic-ref refs/heads/sym "refs/heads/$e"',
    theirs: 'git update-ref -m move refs/heads/sym main~1',
    ours: updates(refNamed('sym')),
  },
  {
    label: 'an update through a symref with a raw name',
    seed: 'git symbolic-ref "refs/heads/$d" "refs/heads/$e"',
    theirs: 'git update-ref -m move "refs/heads/$d" main~1',
    ours: updates(refNamed('d\uDCE9')),
  },
  {
    label: 'an update through a ref file that is a link naming it',
    seed: 'ln -s "refs/heads/$e" .git/refs/heads/sym',
    theirs: 'git update-ref -m move refs/heads/sym main~1',
    ours: updates(refNamed('sym')),
  },
  {
    label: 'an update of a ref file that is a link to its file',
    seed: 'ln -s "$e" .git/refs/heads/sym',
    theirs: 'git update-ref -m move refs/heads/sym main~1',
    ours: updates(refNamed('sym')),
  },
  {
    label: 'a pack of the refs, a ref file being a link to its file',
    seed: 'ln -s "$e" .git/refs/heads/sym',
    theirs: 'git pack-refs --all',
    ours: (repo) => repo.packRefs(),
  },
  {
    label: 'a branch created where an empty raw directory stands',
    seed: 'mkdir -p ".git/refs/heads/$d/$n"',
    theirs: 'git branch "$d"',
    ours: (repo) => repo.branch.create({ name: 'd\uDCE9' }),
  },
  {
    label: 'an entry of its log deleted',
    seed: 'git update-ref -m back "refs/heads/$e" main~1',
    theirs: 'git reflog delete "$e@{0}"',
    ours: (repo) => repo.reflog({ action: 'delete', ref: RAW, index: 0 }),
  },
  {
    label: 'a rename of the remote of a raw tracking ref',
    seed: 'git remote add origin ../elsewhere; git update-ref -m seed refs/remotes/origin/main HEAD; git update-ref -m seed "refs/remotes/origin/$d/$e" HEAD',
    theirs: 'git remote rename origin up',
    ours: (repo) => repo.remote.rename({ from: 'origin', to: 'up' }),
  },
  {
    label: 'a ref of a worktree with a raw id written',
    seed: 'git worktree add -q --detach "../$w"',
    theirs: 'git update-ref "worktrees/$w/refs/bisect/bad" HEAD',
    ours: (repo, dir) =>
      getRefStore(repo.ctx).applyRefUpdates([
        {
          kind: 'set',
          name: 'worktrees/w\uDCE9/refs/bisect/bad' as RefName,
          id: idOf(dir, 'HEAD'),
        },
      ]),
  },
  {
    label: 'a worktree added with a new raw branch',
    theirs: 'git worktree add -q -b "$d/$n/x" ../wt',
    ours: (repo, dir) => repo.worktree.add({ path: path.join(dir, '../wt'), branch: NESTED }),
  },
];

const NEIGHBOURS = [
  { beside: 'nothing', plant: ':' },
  {
    beside: 'a branch and a tag named U+FFFD',
    plant: 'git branch "$f" main~1; git tag "$f" main~1',
  },
];

const ROWS_BY_NEIGHBOUR = NEIGHBOURS.flatMap((neighbour) =>
  ROWS.map((row) => ({ ...neighbour, ...row, seed: `${neighbour.plant}; ${row.seed ?? ':'}` })),
);

interface Refusal extends Row {
  /** What tsgit throws in the repository at `dir`. */
  readonly data: (dir: string) => TsgitErrorData;
}

const REFUSALS: ReadonlyArray<Refusal> = [
  {
    label: 'a branch created below it',
    theirs: 'git branch "$e/x"',
    ours: (repo) => repo.branch.create({ name: `${RAW}/x` }),
    data: (dir) => ({ code: 'NOT_A_DIRECTORY', path: `${dir}/.git/refs/heads/${RAW}` }),
  },
  {
    label: 'a branch created where a directory of refs stands',
    seed: 'git branch "$d/x"',
    theirs: 'git branch "$d"',
    ours: (repo) => repo.branch.create({ name: 'd\uDCE9' }),
    data: (dir) => ({ code: 'FILE_EXISTS', path: `${dir}/.git/refs/heads/d\uDCE9/x` }),
  },
  {
    label: 'an update of it while it is locked',
    seed: ': > ".git/refs/heads/$e.lock"',
    theirs: 'git update-ref "refs/heads/$e" main~1',
    ours: updates(refNamed(RAW)),
    data: () => ({ code: 'REF_LOCKED', name: refNamed(RAW) }),
  },
  {
    label: 'an update of it from a wrong old value',
    theirs: 'git update-ref "refs/heads/$e" main~1 main~1',
    ours: updates(refNamed(RAW), (dir) => idOf(dir, 'main~1')),
    data: (dir) => ({
      code: 'REF_UPDATE_CONFLICT',
      name: refNamed(RAW),
      expected: idOf(dir, 'main~1'),
      actual: idOf(dir, 'main'),
    }),
  },
];

/** The data of what `use` throws. */
const refusalOf = async (
  dir: string,
  use: (repo: Repository) => Promise<unknown>,
): Promise<TsgitErrorData> => {
  try {
    await withRepository(dir, use);
  } catch (err) {
    return (err as TsgitError).data;
  }
  return expect.unreachable();
};

/** Names git and UTF-16 order apart: raw bytes among names from U+0080 to the astral planes. */
const ORDERED = [
  '\\200',
  '\\303\\251',
  '\\351',
  '\\356\\200\\200',
  '\\357\\274\\241',
  '\\357\\277\\275',
  '\\360',
  '\\360\\237\\230\\200',
  '\\377',
  'z',
].map((octal) => `git branch "o$(printf '${octal}')"`);

/** A commit that `holder` alone reaches: its id, in a repository that prunes everything it may. */
const seedAlone = (holder: string): { readonly dir: string; readonly alone: string } => {
  const dir = seedBranches(
    `alone=$(git commit-tree -p main -m alone "main^{tree}"); git config gc.pruneExpire now; ${holder}; echo "$alone" > .git/info/alone`,
  );
  return { dir, alone: readFileSync(path.join(dir, '.git/info/alone'), 'utf8').trim() };
};

const HOLDERS = [
  {
    label: 'a raw branch',
    holder:
      'git config core.logAllRefUpdates false; git update-ref "refs/heads/$d/$n" "$alone"; git reflog expire --expire=now --all',
  },
  {
    label: 'the log of a raw branch',
    holder:
      'git config gc.reflogExpire never; git config gc.reflogExpireUnreachable never; git update-ref -m there "refs/heads/$e" "$alone"; git update-ref -m back "refs/heads/$e" main',
  },
];

const branchesByGit = (dir: string): string =>
  latin1(
    runGitBytes(['-C', dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']),
  );

const branchesBy = async (dir: string): Promise<string> => {
  const { branches } = await withRepository(dir, (repo) => repo.branch.list());
  return latin1(encodeEscaped(branches.map(({ name, id }) => `${name} ${id}\n`).join('')));
};

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'loose raw ref interop, on a host that names it',
  () => {
    describe.each(ROWS_BY_NEIGHBOUR)(
      'Given loose raw branches with $beside beside them',
      ({ label, seed, theirs: script, ours: act }) => {
        describe(`When git and tsgit each run ${label}`, () => {
          it(
            'Then tsgit leaves the refs, logs, files and work tree git leaves',
            async () => {
              // Arrange
              const theirs = seedBranches(seed);
              const ours = seedBranches(seed);
              shell(theirs, script);
              const sut = withRepository;

              // Act
              await sut(ours, (repo) => act(repo, ours));

              // Assert
              expect(stateOf(ours)).toEqual(stateOf(theirs));
            },
            ROW_TIMEOUT,
          );
        });
      },
    );

    describe.each(REFUSALS)(
      'Given loose raw branches',
      ({ label, seed = ':', theirs: script, ours: act, data }) => {
        describe(`When git and tsgit each run ${label}`, () => {
          it(
            'Then both refuse and leave the same state',
            async () => {
              // Arrange
              const theirs = seedBranches(seed);
              const ours = seedBranches(seed);
              const gitExit = exitOf(theirs, script);
              const sut = refusalOf;

              // Act
              const result = await sut(ours, (repo) => act(repo, ours));

              // Assert
              expect(gitExit).toBe(128);
              expect(result).toStrictEqual(data(ours));
              expect(stateOf(ours)).toEqual(stateOf(theirs));
            },
            ROW_TIMEOUT,
          );
        });
      },
    );

    describe.each([
      { label: 'loose', pack: ':' },
      { label: 'packed', pack: 'git pack-refs --all' },
      {
        label: 'packed, then loose again at another commit',
        pack: 'git pack-refs --all; git branch -f "$e" main~1',
      },
    ])('Given raw and plain branches git and UTF-16 order apart, $label', ({ pack }) => {
      const seedOrdered = (): string =>
        seedBranches([...ORDERED, 'git branch "$f"', pack].join('; '));

      describe('When tsgit lists the branches', () => {
        it(
          'Then it lists the names and ids git lists, in its order',
          async () => {
            // Arrange
            const dir = seedOrdered();
            const sut = branchesBy;

            // Act
            const result = await sut(dir);

            // Assert
            expect(result).toBe(branchesByGit(dir));
            expect(result).toContain('refs/heads/caf\xE9 ');
          },
          ROW_TIMEOUT,
        );
      });

      describe('When git and tsgit each pack the refs', () => {
        it(
          'Then tsgit writes the packed-refs git writes',
          async () => {
            // Arrange
            const theirs = seedOrdered();
            const ours = seedOrdered();
            shell(theirs, 'git pack-refs --all');
            const sut = withRepository;

            // Act
            await sut(ours, (repo) => repo.packRefs());

            // Assert
            expect(stateOf(ours)).toEqual(stateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a ref file that is a link to the file of a raw branch', () => {
      describe('When tsgit lists the branches', () => {
        it(
          'Then the link has the id of the raw branch, as git gives it',
          async () => {
            // Arrange
            const dir = seedBranches('ln -s "$l" .git/refs/heads/sym');
            const sut = branchesBy;

            // Act
            const result = await sut(dir);

            // Assert
            expect(result).toBe(branchesByGit(dir));
            expect(result).toContain(`refs/heads/sym ${idOf(dir, 'main~1')}\n`);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(HOLDERS)('Given a commit only $label reaches', ({ holder }) => {
      describe('When git and tsgit each gc, pruning everything they may', () => {
        it(
          'Then both keep it and leave the same refs',
          async () => {
            // Arrange
            const { dir: theirs } = seedAlone(holder);
            const { dir: ours, alone } = seedAlone(holder);
            shell(theirs, 'git gc -q');
            const sut = withRepository;

            // Act
            await sut(ours, (repo) => repo.maintenance({ tasks: ['gc'] }));

            // Assert
            const kept = `git cat-file -e ${alone}`;
            expect([exitOf(ours, kept), exitOf(theirs, kept)]).toEqual([0, 0]);
            expect(stateOf(ours).refs).toBe(stateOf(theirs).refs);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a raw loose ref whose content is no id', () => {
      describe('When git and tsgit each check the repository', () => {
        it(
          'Then both report it on the raw name, and nothing on U+FFFD',
          async () => {
            // Arrange
            const dir = seedBranches('echo garbage > ".git/refs/heads/$e"');
            const { status, stderr } = spawnSync('git', ['-C', dir, 'fsck'], {
              env: DATED_ENV,
              timeout: GIT_SPAWN_TIMEOUT_MS,
            });
            const sut = withRepository;

            // Act
            const result = await sut(dir, (repo) => repo.fsck());

            // Assert
            expect(latin1(stderr)).toContain('error: refs/heads/caf\xE9: badRefContent: garbage');
            expect(result.exitCode).toBe(status);
            expect(result.findings).toContainEqual(
              expect.objectContaining({ ref: refNamed(RAW), msgId: 'badRefContent' }),
            );
            expect(JSON.stringify(result.findings)).not.toContain('\uFFFD');
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('misspelled raw ref interop', () => {
  describe('Given a branch named by the letter e with an acute accent', () => {
    describe('When the two escapes of its bytes name the branch to delete', () => {
      it(
        'Then the name is refused and the branch stays',
        async () => {
          // Arrange
          const dir = initRepo();
          write(dir, 'c', 'x\n');
          commitAll(dir, 'base');
          git(dir, 'branch', '\u00E9');
          const sut = refusalOf;

          // Act
          const result = await sut(dir, (repo) => repo.branch.delete({ name: '\uDCC3\uDCA9' }));

          // Assert
          expect(result).toStrictEqual({
            code: 'INVALID_REF',
            reason: 'ref name must be the spelling of its bytes',
          });
          expect(idOf(dir, 'refs/heads/\u00E9')).toBe(idOf(dir, 'main'));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
