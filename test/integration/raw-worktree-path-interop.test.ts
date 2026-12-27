/**
 * Cross-tool interop — a linked worktree at a path holding a byte that is not UTF-8.
 *
 * @proves
 *   surface:        worktree
 *   bucket:         cross-tool-interop
 *   unique:         a host that cannot name the directory refuses it and is left as git leaves it
 *   interopSurface: worktree
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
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
