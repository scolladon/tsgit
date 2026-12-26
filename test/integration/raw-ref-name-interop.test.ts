/**
 * Cross-tool interop — ref names git orders and stores by byte, bytes outside UTF-8 included.
 *
 * @proves
 *   surface:        branch
 *   bucket:         cross-tool-interop
 *   unique:         a ref name keeps its bytes and git's order through every tsgit command
 *   interopSurface: branch, looseRef, reftable
 */
// cspell:words AUTOCOMPACTION
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit, runGitBytes } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

type Backend = 'files' | 'reftable';

const BACKENDS: ReadonlyArray<Backend> = ['files', 'reftable'];

const ROW_TIMEOUT = 60_000;
const WIDE_A = '\uFF21';
const EMOJI = '\u{1F600}';

const root = mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-ref-name-'));
let made = 0;

const initRepo = (backend: Backend): string => {
  made += 1;
  const dir = path.join(root, `r${made}`);
  runGit(['init', '-q', '-b', 'main', `--ref-format=${backend}`, dir], { env: DATED_ENV });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  return dir;
};

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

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

const tablesOf = (dir: string): ReadonlyArray<string> =>
  readFileSync(path.join(dir, '.git/reftable/tables.list'), 'utf8').trim().split('\n');

/** Two tables: every branch in the older one, the deletion of the emoji one in the newer. */
const seedDeletionInNewerTable = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'branch', WIDE_A);
  git(dir, 'branch', EMOJI);
  git(dir, 'pack-refs');
  runGit(['-C', dir, 'branch', '-q', '-D', EMOJI], {
    env: { ...DATED_ENV, GIT_TEST_REFTABLE_AUTOCOMPACTION: 'false' },
  });
};

const branchNamesOf = (dir: string): string =>
  latin1(runGitBytes(['-C', dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/']));

const branchNamesListedBy = async (dir: string): Promise<string> => {
  const { branches } = await withRepository(dir, (repo) => repo.branch.list());
  return latin1(encodeEscaped(branches.map(({ name }) => `${name}\n`).join('')));
};

const idOf = (dir: string, rev: string): string => git(dir, 'rev-parse', '--verify', rev).trim();

/** One commit on main, and a branch on it under each of the two names. */
const seedWideBranches = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'branch', WIDE_A);
  git(dir, 'branch', EMOJI);
};

describe.skipIf(!GIT_AVAILABLE)('integration — ref names against git', () => {
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('Given a reftable stack whose newer table deletes a branch named above U+FFFF', () => {
    describe('When tsgit lists the branches', () => {
      it(
        'Then it lists the branches git lists',
        async () => {
          // Arrange
          const dir = initRepo('reftable');
          seedDeletionInNewerTable(dir);
          expect(tablesOf(dir)).toHaveLength(2);
          const sut = branchNamesListedBy;

          // Act
          const result = await sut(dir);

          // Assert
          expect(result).toBe(branchNamesOf(dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(BACKENDS)(
    'Given a %s repository with two branches git and `<` order apart',
    (backend) => {
      describe('When tsgit packs the refs', () => {
        it(
          'Then git finds each branch at its commit',
          async () => {
            // Arrange
            const dir = initRepo(backend);
            seedWideBranches(dir);
            const base = idOf(dir, 'main');
            const sut = withRepository;

            // Act
            await sut(dir, (repo) => repo.packRefs());

            // Assert
            expect(idOf(dir, `refs/heads/${WIDE_A}`)).toBe(base);
            expect(idOf(dir, `refs/heads/${EMOJI}`)).toBe(base);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});
