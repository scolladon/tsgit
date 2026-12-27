/**
 * Cross-tool interop — a symbolic link whose target holds a byte that is not UTF-8.
 *
 * @proves
 *   surface:        checkout, status
 *   bucket:         cross-tool-interop
 *   unique:         a link target keeps its bytes from the object to the work tree and back
 *   interopSurface: checkout, status
 */
import { lutimesSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;
const POSIX = process.platform !== 'win32';
/** Older than any index: the recorded stat no longer matches, so the content decides. */
const LONG_AGO = 1_000_000_000;

const TARGETS: ReadonlyArray<readonly [label: string, target: Buffer]> = [
  ['a byte that is not UTF-8', Buffer.from('to\xe9', 'latin1')],
  ['a byte order mark and a byte that is not UTF-8', Buffer.from('\xef\xbb\xbfto\xe9', 'latin1')],
  ['a real replacement character', Buffer.from('to\uFFFD')],
];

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
  });
});
