/**
 * Cross-tool interop — a linked worktree at a path holding a byte that is not UTF-8.
 *
 * @proves
 *   surface:        worktree
 *   bucket:         cross-tool-interop
 *   unique:         a raw directory gets git's state on Linux; a host that cannot name it refuses it and is left as git leaves it
 *   interopSurface: worktree
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import { type OpenNodeRepositoryOptions, openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit, runGitBytes } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;
const ESCAPED = 'w\uDCE9';
/** Node cannot pass a raw byte in `argv`; a shell can. */
const RAW_WORD = `"$(printf 'w\\351')"`;

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-worktree-')));
let made = 0;

/** A directory holding the repository `repo`, with room for its worktrees beside it. */
const seedSite = (): string => {
  made += 1;
  const site = path.join(root, `s${made}`);
  const repo = path.join(site, 'repo');
  mkdirSync(site);
  runGit(['init', '-q', '-b', 'main', repo], { env: DATED_ENV });
  git(repo, 'config', 'user.name', 'A');
  git(repo, 'config', 'user.email', 'a@x');
  write(repo, 'c', 'x\n');
  commitAll(repo, 'base');
  return site;
};

/** git's exit code for `script`, run in the repository of `site`. */
const gitExitOf = (site: string, script: string): number | null =>
  spawnSync('sh', ['-c', script], { cwd: path.join(site, 'repo'), env: DATED_ENV }).status;

/** The entries beside and in the work tree, the admin directory when there is one, and the refs. */
const stateOf = (site: string) => {
  const repo = path.join(site, 'repo');
  const admin = path.join(repo, '.git/worktrees');
  return {
    site: readdirSync(site).sort(),
    worktree: readdirSync(repo).sort(),
    admin: existsSync(admin) ? readdirSync(admin, { recursive: true }).sort() : undefined,
    refs: git(repo, 'for-each-ref'),
    status: git(repo, 'status', '--porcelain'),
  };
};

interface Refusal {
  readonly label: string;
  readonly seed: (repo: string) => void;
  readonly theirs: string;
  readonly ours: (repo: Repository, site: string) => Promise<unknown>;
}

const REFUSALS: ReadonlyArray<Refusal> = [
  {
    label: 'worktree.add detached',
    seed: () => {},
    theirs: `git worktree add -q --detach ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED), detach: true }),
  },
  {
    label: 'worktree.add with a new branch',
    seed: () => {},
    theirs: `git worktree add -q -b nb ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED), branch: 'nb' }),
  },
  {
    label: 'worktree.add below the directory',
    seed: () => {},
    theirs: `git worktree add -q --detach ../${RAW_WORD}/x`,
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED, 'x'), detach: true }),
  },
  {
    label: 'worktree.move',
    seed: (repo) => void git(repo, 'worktree', 'add', '-q', '--detach', '../linked'),
    theirs: `git worktree move ../linked ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.move(path.join(site, 'linked'), path.join(site, ESCAPED)),
  },
];

const seeded = (row: Refusal): string => {
  const site = seedSite();
  row.seed(path.join(site, 'repo'));
  return site;
};

/** What tsgit throws for the row, run in the repository of `site`. */
const refusalOf = async (row: Refusal, site: string): Promise<unknown> => {
  const sut = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    await row.ours(sut, site);
    return expect.unreachable();
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  } finally {
    await sut.dispose();
  }
};

const UNWRITABLE_PARENT: Refusal = {
  label: 'worktree.add under an unwritable directory',
  seed: (repo) => {
    const parent = path.join(repo, '../locked');
    mkdirSync(parent);
    chmodSync(parent, 0o555);
  },
  theirs: 'git worktree add -q --detach ../locked/x',
  ours: (repo, site) => repo.worktree.add({ path: path.join(site, 'locked/x'), detach: true }),
};

/** Windows has no such directory mode, and root writes through it. */
const HONOURS_DIRECTORY_MODE = process.platform !== 'win32' && process.getuid?.() !== 0;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'darwin')(
  'raw worktree path interop',
  () => {
    describe('Given a host that cannot name the directory', () => {
      describe('When a worktree goes to it', () => {
        it.each(REFUSALS)(
          'Then $label is refused, as git refuses it',
          async (row) => {
            // Arrange
            const theirs = seeded(row);
            const ours = seeded(row);

            // Act
            const result = await refusalOf(row, ours);

            // Assert
            expect(gitExitOf(theirs, row.theirs)).toBe(128);
            expect(result).toStrictEqual({
              code: 'UNSUPPORTED_OPERATION',
              operation: 'filesystem',
              reason: 'the path holds a byte that is not UTF-8',
            });
          },
          ROW_TIMEOUT,
        );

        it.each(REFUSALS)(
          'Then $label leaves what git leaves',
          async (row) => {
            // Arrange
            const theirs = seeded(row);
            const ours = seeded(row);
            gitExitOf(theirs, row.theirs);

            // Act
            await refusalOf(row, ours);

            // Assert
            expect(stateOf(ours)).toStrictEqual(stateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE || !HONOURS_DIRECTORY_MODE)(
  'refused worktree directory interop',
  () => {
    describe('Given a plain name under a directory that cannot be written', () => {
      describe('When worktree.add is refused', () => {
        it(
          'Then it leaves what git leaves',
          async () => {
            // Arrange
            const theirs = seeded(UNWRITABLE_PARENT);
            const ours = seeded(UNWRITABLE_PARENT);
            const gitExit = gitExitOf(theirs, UNWRITABLE_PARENT.theirs);

            // Act
            await refusalOf(UNWRITABLE_PARENT, ours);

            // Assert
            expect(gitExit).toBe(128);
            expect(stateOf(ours)).toStrictEqual(stateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

const REPLACED = 'w\uFFFD';
const IO_MODES = ['sync-fast-path', 'threadpool'] as const;

/** Files whose content differs by the clock, by a stat, or by what a pack holds: their name is compared. */
const NAME_ONLY = /^repo\/\.git\/(?:objects\/|(?:worktrees\/[^/]*\/)?(?:index$|logs\/))/;

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

const contentOf = (site: string, name: string, file: Buffer, isLink: boolean): string => {
  if (NAME_ONLY.test(name)) return '';
  const bytes = isLink ? readlinkSync(file, 'buffer') : readFileSync(file);
  return latin1(bytes).replaceAll(site, '<site>');
};

/** Every entry below the site by its bytes, one Latin-1 character each; a directory has a slash, a file its content. */
const treeOf = (site: string, below = Buffer.alloc(0)): ReadonlyArray<readonly [string, string]> =>
  readdirSync(Buffer.concat([Buffer.from(`${site}/`), below]), {
    withFileTypes: true,
    encoding: 'buffer',
  }).flatMap((entry) => {
    const relative = Buffer.concat([below, entry.name]);
    const name = latin1(relative);
    const file = Buffer.concat([Buffer.from(`${site}/`), relative]);
    if (!entry.isDirectory()) {
      return [[name, contentOf(site, name, file, entry.isSymbolicLink())] as const];
    }
    const nested = treeOf(site, Buffer.concat([relative, Buffer.from('/')]));
    return [[`${name}/`, ''] as const, ...nested];
  });

const ADMIN = 'repo/.git/worktrees/';

/** The tree less an empty `worktrees`, which only git removes, on a plain name too. */
const comparedTreeOf = (site: string): Readonly<Record<string, string>> => {
  const entries = treeOf(site);
  const holdsAdmin = entries.some(([name]) => name !== ADMIN && name.startsWith(ADMIN));
  return Object.fromEntries(entries.filter(([name]) => holdsAdmin || name !== ADMIN));
};

/** `comparedTreeOf` less the objects: a commit writes its tree before the hook. */
const treeWithoutObjects = (site: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(comparedTreeOf(site)).filter(([name]) => !name.startsWith('repo/.git/objects/')),
  );

const addsWorktree = (word: string) => `git worktree add -q --detach ../${word}`;

/** `script`, run by a shell in the repository of `site`; it must succeed. */
const shell = (site: string, script: string): void => {
  expect(gitExitOf(site, script)).toBe(0);
};

const withRepository = async <T>(
  options: OpenNodeRepositoryOptions,
  run: (repo: Repository) => Promise<T>,
): Promise<T> => {
  const repo = await openRepository(options);
  try {
    return await run(repo);
  } finally {
    await repo.dispose();
  }
};

interface RawRow {
  readonly label: string;
  /** Shell commands run by git in both repositories before the compared one. */
  readonly seed: string;
  readonly theirs: string;
  readonly ours: (repo: Repository, site: string) => Promise<unknown>;
}

const RAW_ROWS: ReadonlyArray<RawRow> = [
  {
    label: 'worktree.add',
    seed: ':',
    theirs: addsWorktree(RAW_WORD),
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED), detach: true }),
  },
  {
    label: 'worktree.add below it',
    seed: ':',
    theirs: addsWorktree(`${RAW_WORD}/sub`),
    ours: (repo, site) =>
      repo.worktree.add({ path: path.join(site, ESCAPED, 'sub'), detach: true }),
  },
  {
    label: 'worktree.move to it',
    seed: addsWorktree('linked'),
    theirs: `git worktree move ../linked ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.move(path.join(site, 'linked'), path.join(site, ESCAPED)),
  },
  {
    label: 'worktree.move from it',
    seed: addsWorktree(RAW_WORD),
    theirs: `git worktree move ../${RAW_WORD} ../moved`,
    ours: (repo, site) => repo.worktree.move(path.join(site, ESCAPED), path.join(site, 'moved')),
  },
  {
    label: 'worktree.remove',
    seed: addsWorktree(RAW_WORD),
    theirs: `git worktree remove ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.remove(path.join(site, ESCAPED)),
  },
  {
    label: 'worktree.remove after an unlock',
    seed: `${addsWorktree(RAW_WORD)} && git worktree lock ../${RAW_WORD} && git worktree unlock ../${RAW_WORD}`,
    theirs: `git worktree remove ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.remove(path.join(site, ESCAPED)),
  },
  {
    label: 'worktree.remove, forced, of one that holds a raw file',
    seed: `${addsWorktree(RAW_WORD)} && mkdir ../${RAW_WORD}/d && echo x > ../${RAW_WORD}/d/${RAW_WORD}`,
    theirs: `git worktree remove --force ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.remove(path.join(site, ESCAPED), { force: true }),
  },
];

type Plant = (site: string) => void;

const plantNothing: Plant = () => {};
const plantReplaced: Plant = (site) => write(site, `${REPLACED}/keep`, 'k\n');

const NEIGHBOURS = [
  { beside: 'nothing', plant: plantNothing },
  { beside: 'a U+FFFD directory', plant: plantReplaced },
];

const RAW_ROWS_BY_NEIGHBOUR = NEIGHBOURS.flatMap((neighbour) =>
  RAW_ROWS.map((row) => ({ ...row, ...neighbour })),
);

const seedRaw = (plant: Plant, seed: string): string => {
  const site = seedSite();
  plant(site);
  shell(site, seed);
  return site;
};

const inRepository = <T>(site: string, run: (repo: Repository) => Promise<T>): Promise<T> =>
  withRepository({ cwd: path.join(site, 'repo') }, run);

/** The path of each worktree git lists, by its bytes. */
const gitWorktreePaths = (site: string): ReadonlyArray<string> =>
  latin1(runGitBytes(['-C', path.join(site, 'repo'), 'worktree', 'list', '--porcelain', '-z']))
    .split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));

/** The admin directories, by the bytes of their ids. */
const adminNamesOf = (site: string): ReadonlyArray<string> =>
  readdirSync(path.join(site, ADMIN), { encoding: 'buffer' }).map(latin1);

const headOf = (site: string, gitDir: string): string =>
  readFileSync(path.join(site, 'repo', gitDir, 'HEAD'), 'utf8');

/** What git leaves of the object `oid` and of the admin directories. */
const survivorsOf = (site: string, oid: string) => ({
  object: gitExitOf(site, `git cat-file -e ${oid}`),
  admin: treeOf(site)
    .map(([name]) => name)
    .filter((name) => /^repo\/\.git\/worktrees\/[^/]*\/(?:gitdir|HEAD)$/.test(name)),
});

/** Commits in the worktree with a detached `HEAD`, which alone holds the commit; its id is the answer. */
const commitDetached = (site: string, word: string): string => {
  const commands = `cd ../${word} && git commit -q --allow-empty -m alone && git rev-parse HEAD`;
  const { stdout } = spawnSync('sh', ['-c', commands], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    encoding: 'utf8',
  });
  return stdout.trim();
};

const PRUNE_NOW =
  'git config gc.pruneExpire now && git config gc.worktreePruneExpire now && git config gc.reflogExpire now';

const LIVE_WORKTREES = [
  { label: 'a raw directory', word: RAW_WORD },
  { label: 'a directory below a raw one', word: `${RAW_WORD}/sub` },
];

/** A hook that leaves `ran` in the directory it runs in. */
const HOOK = '#!/bin/sh\ntouch ran\n';

const seedHooked = (): string => {
  const site = seedRaw(
    plantReplaced,
    `${addsWorktree(RAW_WORD)} && cd ../${RAW_WORD} && echo y > c && git add c`,
  );
  const hook = path.join(site, 'repo/.git/hooks/pre-commit');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, HOOK, { mode: 0o755 });
  return site;
};

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'raw worktree path interop, on a host that names it',
  () => {
    describe.each(RAW_ROWS_BY_NEIGHBOUR)(
      'Given a raw directory with $beside beside it',
      ({ label, plant, seed, theirs: script, ours: act }) => {
        describe(`When ${label} runs`, () => {
          it(
            'Then it leaves what git leaves',
            async () => {
              // Arrange
              const theirs = seedRaw(plant, seed);
              const ours = seedRaw(plant, seed);
              shell(theirs, script);

              // Act
              await inRepository(ours, (sut) => act(sut, ours));

              // Assert
              expect(comparedTreeOf(ours)).toStrictEqual(comparedTreeOf(theirs));
            },
            ROW_TIMEOUT,
          );
        });
      },
    );

    describe('Given a locked worktree in a raw directory', () => {
      describe('When worktree.remove runs', () => {
        it(
          'Then it is refused, as git refuses it, and nothing changes',
          async () => {
            // Arrange
            const seed = `${addsWorktree(RAW_WORD)} && git worktree lock ../${RAW_WORD}`;
            const site = seedRaw(plantNothing, seed);
            const before = comparedTreeOf(site);
            const target = path.join(site, ESCAPED);

            // Act
            const result = await inRepository(site, async (sut) => {
              try {
                await sut.worktree.remove(target);
                return expect.unreachable();
              } catch (error) {
                return (error as TsgitError).data;
              }
            });

            // Assert
            expect(result).toStrictEqual({ code: 'WORKTREE_LOCKED', path: target, reason: '' });
            expect(gitExitOf(site, `git worktree remove ../${RAW_WORD}`)).toBe(128);
            expect(comparedTreeOf(site)).toStrictEqual(before);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given worktrees in raw directories, below one and in plain ones', () => {
      describe('When worktree.list runs', () => {
        it(
          'Then it gives the paths git gives, in its order, and none is prunable',
          async () => {
            // Arrange
            const words = [`"$(printf 'v\\351')"/sub`, `"$(printf 'w\\200')"`, 'w\u00E9', RAW_WORD];
            const site = seedRaw(
              plantReplaced,
              [...words, 'w\u{1F600}'].map(addsWorktree).join(' && '),
            );

            // Act
            const result = await inRepository(site, (sut) => sut.worktree.list());

            // Assert
            const paths = result.entries.map((entry) => latin1(encodeEscaped(entry.path)));
            expect(paths).toStrictEqual(gitWorktreePaths(site));
            expect(paths).toContain(`${site}/w\xE9`);
            expect(paths).toContain(`${site}/v\xE9/sub`);
            expect(result.entries.filter((entry) => entry.prunable !== undefined)).toStrictEqual(
              [],
            );
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a lock reason that holds a raw byte', () => {
      describe('When worktree.list runs', () => {
        it(
          'Then it gives the bytes git gives',
          async () => {
            // Arrange
            const reason = `"$(printf 'r\\351')"`;
            const site = seedRaw(
              plantNothing,
              `${addsWorktree('linked')} && git worktree lock --reason ${reason} ../linked`,
            );

            // Act
            const result = await inRepository(site, (sut) => sut.worktree.list());

            // Assert
            const listed = latin1(
              runGitBytes(['-C', path.join(site, 'repo'), 'worktree', 'list', '--porcelain', '-z']),
            );
            expect(result.entries[1]?.locked).toStrictEqual({ reason: 'r\uDCE9' });
            expect(listed).toContain('locked r\xE9\0');
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given three admin directories that name one worktree, two of them raw', () => {
      describe('When gc prunes the duplicates', () => {
        it(
          'Then the one git keeps is kept',
          async () => {
            // Arrange
            const copies = [`"$(printf 'w\\200')"`, RAW_WORD].map(
              (word) => `cp -R .git/worktrees/w\u00E9 .git/worktrees/${word}`,
            );
            const seed = [addsWorktree('w\u00E9'), ...copies, PRUNE_NOW].join(' && ');
            const theirs = seedRaw(plantNothing, seed);
            const ours = seedRaw(plantNothing, seed);
            shell(theirs, 'git worktree prune --expire=now');

            // Act
            await inRepository(ours, (sut) => sut.maintenance({ tasks: ['gc'] }));

            // Assert
            const result = adminNamesOf(ours);
            expect(result).toStrictEqual(['w\x80']);
            expect(result).toStrictEqual(adminNamesOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(LIVE_WORKTREES)(
      'Given a live worktree in $label, whose detached commit nothing else holds',
      ({ word }) => {
        describe('When gc prunes everything it may', () => {
          it(
            'Then the commit and the admin directory stay, as git keeps them',
            async () => {
              // Arrange
              const seed = `${addsWorktree(word)} && ${PRUNE_NOW}`;
              const theirs = seedRaw(plantNothing, seed);
              const ours = seedRaw(plantNothing, seed);
              const oid = commitDetached(ours, word);
              commitDetached(theirs, word);
              shell(theirs, 'git gc -q');

              // Act
              await inRepository(ours, (sut) => sut.maintenance({ tasks: ['gc'] }));

              // Assert
              const result = survivorsOf(ours, oid);
              expect(result).toStrictEqual(survivorsOf(theirs, oid));
              expect(result.object).toBe(0);
              expect(result.admin).toHaveLength(2);
            },
            ROW_TIMEOUT,
          );
        });
      },
    );

    describe.each(IO_MODES)('Given the %s mode', (io) => {
      describe('When a repository opened in a raw worktree detaches HEAD', () => {
        it(
          "Then the worktree's HEAD moves and the main one does not, as with git",
          async () => {
            // Arrange
            const seed = `git worktree add -q -b side ../${RAW_WORD}`;
            const theirs = seedRaw(plantReplaced, seed);
            const ours = seedRaw(plantReplaced, seed);
            shell(theirs, `cd ../${RAW_WORD} && git checkout -q --detach`);

            // Act
            await withRepository({ cwd: path.join(ours, ESCAPED), io }, (sut) =>
              sut.checkout({ rev: 'side', detach: true }),
            );

            // Assert
            const heads = Object.entries(comparedTreeOf(ours)).filter(([name]) =>
              name.endsWith('/HEAD'),
            );
            const expected = comparedTreeOf(theirs);
            expect(heads).toStrictEqual(heads.map(([name]) => [name, expected[name]]));
            expect(heads.map(([name]) => name)).toContain('repo/.git/worktrees/w\xE9/HEAD');
            expect(headOf(ours, '.git')).toBe('ref: refs/heads/main\n');
          },
          ROW_TIMEOUT,
        );
      });

      describe('When a raw directory and the U+FFFD one beside it each hold a repository', () => {
        it(
          'Then opening the raw directory opens its own repository',
          async () => {
            // Arrange
            const seed = `git init -q -b raw ../${RAW_WORD} && git init -q -b other ../${REPLACED}`;
            const site = seedRaw(plantNothing, seed);
            const cwd = path.join(site, ESCAPED);

            // Act
            const result = await withRepository({ cwd, io }, async (sut) => ({
              layout: sut.ctx.layout,
              head: await sut.ctx.fs.readUtf8(`${sut.ctx.layout.gitDir}/HEAD`),
            }));

            // Assert
            expect(result.layout.workDir).toBe(cwd);
            expect(result.layout.gitDir).toBe(`${cwd}/.git`);
            expect(result.head).toBe('ref: refs/heads/raw\n');
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a runnable pre-commit hook, a raw worktree and a U+FFFD directory beside it', () => {
      describe('When a commit runs in the worktree', () => {
        it(
          'Then it is refused before the hook runs anywhere, and no commit is made',
          async () => {
            // Arrange
            const site = seedHooked();
            const before = treeWithoutObjects(site);

            // Act
            const result = await withRepository({ cwd: path.join(site, ESCAPED) }, async (sut) => {
              try {
                await sut.commit({ message: 'm' });
                return expect.unreachable();
              } catch (error) {
                return (error as TsgitError).data;
              }
            });

            // Assert
            expect(result).toStrictEqual({
              code: 'HOOK_FAILED',
              hook: 'pre-commit',
              exitCode: 126,
              stderr: 'cannot run the hook: a path holds a byte that is not UTF-8',
            });
            expect(treeWithoutObjects(site)).toStrictEqual(before);
          },
          ROW_TIMEOUT,
        );

        it(
          'Then git runs the hook in the worktree and commits',
          () => {
            // Arrange
            const site = seedHooked();
            const head = 'repo/.git/worktrees/w\xE9/HEAD';
            const before = comparedTreeOf(site)[head];

            // Act
            shell(site, `cd ../${RAW_WORD} && git commit -q -m m`);

            // Assert
            const result = comparedTreeOf(site);
            expect(result['w\xE9/ran']).toBe('');
            expect(result[head]).not.toBe(before);
            expect(readdirSync(path.join(site, REPLACED))).toStrictEqual(['keep']);
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

/** A raw name in the main work tree. */
const RAW_FILE = `"$(printf 'f\\351')"`;
const TRACKED = `echo one > ${RAW_FILE} && git add . && git commit -q -m raw`;
const DECODED = 'f\uFFFD';
/** U+FFFD on disk, one Latin-1 character per byte. */
const DECODED_BYTES = 'f\xEF\xBF\xBD';

/** What a repository answers after `seed`, then its work tree and the names in its index. */
const answerAfter = async (seed: string, act: (repo: Repository) => Promise<unknown>) => {
  const site = seedRaw(plantNothing, seed);
  const repo = path.join(site, 'repo');
  const answer = await inRepository(site, act);
  return {
    answer,
    files: Object.fromEntries(treeOf(repo).filter(([name]) => !name.startsWith('.git/'))),
    index: latin1(runGitBytes(['-C', repo, 'ls-files', '-z']))
      .split('\0')
      .slice(0, -1),
  };
};

const statusOf = async (repo: Repository) => {
  const { changes, untracked } = await repo.status();
  return { changes: changes.map((change) => [change.path, change.unstaged]), untracked };
};

/** The code and the last part of the path of what `add` throws. */
const addRefusal = async (repo: Repository) => {
  try {
    await repo.add(['.']);
    return expect.unreachable();
  } catch (error) {
    const { data } = error as TsgitError;
    return data.code === 'FILE_NOT_FOUND' ? path.basename(data.path) : data;
  }
};

const checkoutOf = (rev: string) => async (repo: Repository) =>
  (await repo.checkout({ rev })).changedPaths;

const DECODED_ROWS = [
  {
    label: 'status, on an untracked raw file',
    seed: `echo one > ${RAW_FILE}`,
    act: statusOf,
    expected: {
      answer: { changes: [], untracked: [DECODED] },
      files: { c: 'x\n', 'f\xE9': 'one\n' },
      index: ['c'],
    },
  },
  {
    label: 'status, on a tracked raw file',
    seed: TRACKED,
    act: statusOf,
    expected: {
      answer: { changes: [[DECODED, 'deleted']], untracked: [DECODED] },
      files: { c: 'x\n', 'f\xE9': 'one\n' },
      index: ['c', 'f\xE9'],
    },
  },
  {
    label: 'add of everything, refused on an untracked raw file',
    seed: `echo one > ${RAW_FILE}`,
    act: addRefusal,
    expected: {
      answer: DECODED,
      files: { c: 'x\n', 'f\xE9': 'one\n' },
      index: ['c'],
    },
  },
  {
    label: 'add of everything, on a raw file and a U+FFFD one',
    seed: `echo one > ${RAW_FILE} && echo two > ${DECODED}`,
    act: async (repo: Repository) => (await repo.add(['.'])).added,
    expected: {
      answer: [DECODED],
      files: { c: 'x\n', 'f\xE9': 'one\n', [DECODED_BYTES]: 'two\n' },
      index: ['c', DECODED_BYTES],
    },
  },
  {
    label: 'checkout, over a tracked raw file that changes',
    seed: `${TRACKED} && echo two > ${RAW_FILE} && git commit -qam two`,
    act: checkoutOf('main~1'),
    expected: {
      answer: 1,
      files: { c: 'x\n', 'f\xE9': 'two\n' },
      index: ['c', 'f\xE9'],
    },
  },
  {
    label: 'checkout, to a commit that adds a raw file',
    seed: `${TRACKED} && git checkout -q main~1`,
    act: checkoutOf('main'),
    expected: { answer: 1, files: { c: 'x\n' }, index: ['c', 'f\xE9'] },
  },
];

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'raw names of the work tree',
  () => {
    describe.each(DECODED_ROWS)('Given a raw name in the work tree', (row) => {
      describe(`When tsgit runs ${row.label}`, () => {
        it(
          'Then the name is read as U+FFFD, and the raw file stays as it was',
          async () => {
            // Arrange
            const sut = row.act;

            // Act
            const result = await answerAfter(row.seed, sut);

            // Assert
            expect(result).toStrictEqual(row.expected);
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
