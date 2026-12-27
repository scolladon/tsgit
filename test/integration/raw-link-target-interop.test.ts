/**
 * Cross-tool interop — a symbolic link whose target holds a byte that is not UTF-8.
 *
 * @proves
 *   surface:        add, blame, checkout, merge, snapshot, stash, status
 *   bucket:         cross-tool-interop
 *   unique:         a link target keeps its bytes from the object to the work tree and back
 *   interopSurface: add, blame, checkout, merge, stash, status
 */
import {
  lutimesSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, lsStage, runGit, runGitBytes, writeTreeOf } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, remove, write } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;
const POSIX = process.platform !== 'win32';
/** Older than any index: the recorded stat no longer matches, so the content decides. */
const LONG_AGO = 1_000_000_000;

const TARGETS: ReadonlyArray<readonly [label: string, target: Buffer]> = [
  ['a byte that is not UTF-8', Buffer.from('to\xe9', 'latin1')],
  ['a byte order mark and a byte that is not UTF-8', Buffer.from('\xef\xbb\xbfto\xe9', 'latin1')],
  ['a real replacement character', Buffer.from('to\uFFFD')],
];

const AUTHOR = { name: 'A', email: 'a@x', timestamp: 1_700_000_000, timezoneOffset: '+0000' };

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-link-target-')));
let made = 0;

const linkOf = (dir: string): string => path.join(dir, 'link');
const targetIn = (dir: string): Buffer => readlinkSync(linkOf(dir), { encoding: 'buffer' });
const ageLink = (dir: string): void => lutimesSync(linkOf(dir), LONG_AGO, LONG_AGO);

/** On `main`, without the link; `side` holds it. */
const repositoryWithLinkOnSide = (target: Buffer): string => {
  made += 1;
  const dir = path.join(root, `r${made}`);
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  symlinkSync(target, linkOf(dir));
  commitAll(dir, 'link');
  git(dir, 'checkout', '-q', 'main');
  return dir;
};

const linkTo = (dir: string, target: Buffer): void => {
  remove(dir, 'link');
  symlinkSync(target, linkOf(dir));
};

/** `side` holds the link and `main` has moved on, so taking it needs a true merge. */
const repositoryWithDivergedLink = (target: Buffer): string => {
  const dir = repositoryWithLinkOnSide(target);
  write(dir, 'c', 'y\n');
  commitAll(dir, 'main');
  return dir;
};

/** `link` is committed to `old`; the work tree points it at `target`. */
const repositoryWithChangedLink = (target: Buffer): string => {
  made += 1;
  const dir = path.join(root, `r${made}`);
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  linkTo(dir, Buffer.from('old'));
  commitAll(dir, 'base');
  linkTo(dir, target);
  return dir;
};

/** The id git gives a changed work-tree link, read from the header of its patch. */
const patchedIdIn = (dir: string): string | undefined =>
  /^index [0-9a-f]+\.\.([0-9a-f]+)/m.exec(git(dir, 'diff', '--full-index'))?.[1];

const FIELDS_BEFORE_THE_SCORE = 8;

/** `R<score> <to>\t<from>`, the tail of the one record of `git status --porcelain=v2`. */
const renameRecordIn = (dir: string): string =>
  git(dir, 'status', '--porcelain=v2').trim().split(' ').slice(FIELDS_BEFORE_THE_SCORE).join(' ');

const BLAME_CONTENT_MARKER = 0x09;

/** The content of the one line `git blame --porcelain` prints, without the line end it adds. */
const blamedContentIn = (dir: string): Uint8Array => {
  const output = runGitBytes(['-C', dir, 'blame', '--porcelain', 'link'], { env: DATED_ENV });
  return output.slice(output.indexOf(BLAME_CONTENT_MARKER) + 1, -1);
};

const withRepository = async <T>(
  dir: string,
  use: (repo: Repository) => Promise<T>,
): Promise<T> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await use(repo);
  } finally {
    await repo.dispose();
  }
};

const workTreeLinkId = async (repo: Repository): Promise<string | undefined> => {
  for await (const entry of repo.snapshot.workdir().entries()) {
    if (entry.path === 'link') return entry.hash();
  }
  return undefined;
};

const pushThenPop = async (repo: Repository): Promise<void> => {
  await repo.stash.push();
  await repo.stash.pop();
};

const checkoutSide = (dir: string): Promise<unknown> =>
  withRepository(dir, (repo) => repo.checkout({ rev: 'side' }));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('raw link target interop', () => {
  describe.each(TARGETS)('Given a committed link whose target holds %s', (_label, target) => {
    describe('When tsgit checks it out', () => {
      it(
        'Then the link holds the bytes git writes',
        async () => {
          // Arrange
          const peer = repositoryWithLinkOnSide(target);
          const own = repositoryWithLinkOnSide(target);
          git(peer, 'checkout', '-q', 'side');
          const sut = checkoutSide;

          // Act
          await sut(own);

          // Assert
          const result = targetIn(own);
          expect(result).toStrictEqual(targetIn(peer));
          expect(result).toStrictEqual(target);
        },
        ROW_TIMEOUT,
      );

      it(
        'Then git finds the link unmodified',
        async () => {
          // Arrange
          const dir = repositoryWithLinkOnSide(target);
          const sut = checkoutSide;

          // Act
          await sut(dir);

          // Assert
          ageLink(dir);
          expect(git(dir, 'status', '--porcelain')).toBe('');
        },
        ROW_TIMEOUT,
      );
    });

    describe.each([
      ['git', async (dir: string): Promise<unknown> => git(dir, 'checkout', '-q', 'side')],
      ['tsgit', checkoutSide],
    ] as const)(
      'When status reads the link %s checked out, its times changed',
      (_tool, checkout) => {
        it(
          'Then the work tree is clean',
          async () => {
            // Arrange
            const dir = repositoryWithLinkOnSide(target);
            await checkout(dir);
            ageLink(dir);
            const sut = (repo: Repository) => repo.status();

            // Act
            const result = await withRepository(dir, sut);

            // Assert
            expect(result.changes).toStrictEqual([]);
            expect(result.clean).toBe(true);
          },
          ROW_TIMEOUT,
        );
      },
    );

    describe('When tsgit switches to a branch without it, its times changed', () => {
      it(
        'Then the link is no local change and goes away, as with git',
        async () => {
          // Arrange
          const peer = repositoryWithLinkOnSide(target);
          const own = repositoryWithLinkOnSide(target);
          for (const dir of [peer, own]) {
            git(dir, 'checkout', '-q', 'side');
            ageLink(dir);
          }
          git(peer, 'checkout', '-q', 'main');
          const sut = (repo: Repository) => repo.checkout({ rev: 'main' });

          // Act
          await withRepository(own, sut);

          // Assert
          const [ours, theirs] = [own, peer].map((dir) => git(dir, 'status', '--porcelain', '-b'));
          expect(ours).toBe(theirs);
          expect(() => targetIn(own)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit adds it over another target', () => {
      it(
        'Then the index names the blob git stages',
        async () => {
          // Arrange
          const peer = repositoryWithChangedLink(target);
          const own = repositoryWithChangedLink(target);
          git(peer, 'add', 'link');
          const sut = (repo: Repository) => repo.add(['link']);

          // Act
          await withRepository(own, sut);

          // Assert
          expect(lsStage(own)).toBe(lsStage(peer));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit pushes it to the stash', () => {
      it(
        'Then the stash holds the tree git records and the old link is back',
        async () => {
          // Arrange
          const peer = repositoryWithChangedLink(target);
          const own = repositoryWithChangedLink(target);
          git(peer, 'stash', 'push', '-q');
          const sut = (repo: Repository) => repo.stash.push();

          // Act
          await withRepository(own, sut);

          // Assert
          const [ours, theirs] = [own, peer].map((dir) => git(dir, 'ls-tree', 'refs/stash'));
          expect(ours).toBe(theirs);
          expect(targetIn(own)).toStrictEqual(targetIn(peer));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit pops the stash it pushed', () => {
      it(
        'Then the link and the status are those git leaves',
        async () => {
          // Arrange
          const peer = repositoryWithChangedLink(target);
          const own = repositoryWithChangedLink(target);
          git(peer, 'stash', 'push', '-q');
          git(peer, 'stash', 'pop', '-q');
          const sut = pushThenPop;

          // Act
          await withRepository(own, sut);

          // Assert
          const [ours, theirs] = [own, peer].map((dir) => git(dir, 'status', '--porcelain'));
          expect(ours).toBe(theirs);
          expect(targetIn(own)).toStrictEqual(targetIn(peer));
          expect(targetIn(own)).toStrictEqual(target);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit blames the changed link in the work tree', () => {
      it(
        'Then its line holds the bytes git prints',
        async () => {
          // Arrange
          const dir = repositoryWithChangedLink(target);
          const sut = (repo: Repository) => repo.blame('link', { worktree: true });

          // Act
          const result = await withRepository(dir, sut);

          // Assert
          expect(result.lines.map((line) => Buffer.from(line.content))).toStrictEqual([
            Buffer.from(blamedContentIn(dir)),
          ]);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit reads the changed link from the work tree', () => {
      it(
        'Then its id is the one git writes in the patch',
        async () => {
          // Arrange
          const dir = repositoryWithChangedLink(target);
          const sut = (repo: Repository) => workTreeLinkId(repo);

          // Act
          const result = await withRepository(dir, sut);

          // Assert
          expect(result).toBe(patchedIdIn(dir));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When tsgit merges the branch that holds it', () => {
      it(
        'Then the tree and the link are those git writes',
        async () => {
          // Arrange
          const peer = repositoryWithDivergedLink(target);
          const own = repositoryWithDivergedLink(target);
          git(peer, 'merge', '-q', '--no-edit', 'side');
          const sut = (repo: Repository) => repo.merge.run({ rev: 'side', author: AUTHOR });

          // Act
          await withRepository(own, sut);

          // Assert
          expect(writeTreeOf(own)).toBe(writeTreeOf(peer));
          expect(targetIn(own)).toStrictEqual(targetIn(peer));
          expect(git(own, 'status', '--porcelain')).toBe('');
        },
        ROW_TIMEOUT,
      );
    });

    describe('When status pairs it with the intent-to-add path it moved to', () => {
      it(
        'Then the rename and its score are those git reports',
        async () => {
          // Arrange
          const dir = repositoryWithChangedLink(target);
          commitAll(dir, 'raw');
          renameSync(linkOf(dir), path.join(dir, 'moved'));
          git(dir, 'add', '-N', 'moved');
          const sut = (repo: Repository) => repo.status();

          // Act
          const result = await withRepository(dir, sut);

          // Assert
          const pairs = result.changes.map(
            ({ path: to, origin }) => `R${origin?.score} ${to}\t${origin?.path}`,
          );
          expect(pairs).toStrictEqual([renameRecordIn(dir)]);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
