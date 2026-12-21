/**
 * Cross-tool interop — the directories a cone narrowing keeps for the untracked files they hold
 * are reported in git's order: the index order of their `<dir>/` names, which is raw-byte order,
 * so `a-b/` and `a.b/` come before `a/`.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         untrackedDirectories lists kept directories in git's byte order of `<dir>/`
 *   interopSurface: sparseCheckout
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/index.js';
import { sparseCheckoutSet } from '../../src/application/commands/sparse-checkout.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import { keptDirectories } from './sparse-checkout-twin-fixtures.js';

const PINNED_DATE = '@1700000000 +0000';
const env = () => ({
  ...runGitEnv(),
  GIT_AUTHOR_DATE: PINNED_DATE,
  GIT_COMMITTER_DATE: PINNED_DATE,
});
const gitIn = (repo: string, args: ReadonlyArray<string>): string =>
  runGit(['-C', repo, ...args], { env: env() });

/** `directories` and `keep` tracked, the cone holding all of them, an untracked file in each directory. */
const seed = async (repo: string, directories: ReadonlyArray<string>): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
  for (const directory of [...directories, 'keep']) {
    await mkdir(path.join(repo, directory));
    await writeFile(path.join(repo, directory, 't'), 't\n');
  }
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', 'base']);
  gitIn(repo, ['sparse-checkout', 'set', '--cone', ...directories, 'keep']);
  for (const directory of directories) await writeFile(path.join(repo, directory, 'u'), 'u\n');
};

describe.skipIf(!GIT_AVAILABLE)('sparse-checkout kept directory order interop', () => {
  let root: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-kept-order-')));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe.each([
    ['a and a-b', ['a', 'a-b']],
    ['a and a.b', ['a', 'a.b']],
    ['a and ab', ['a', 'ab']],
  ] as const)(
    'Given %s outside the narrowed cone, each holding an untracked file',
    (_label, directories) => {
      describe('When both tools narrow the cone to keep', () => {
        it('Then tsgit reports the kept directories in the order git warns about them', async () => {
          // Arrange
          const gitRepo = path.join(root, 'git');
          const tsgitRepo = path.join(root, 'tsgit');
          await seed(gitRepo, directories);
          await seed(tsgitRepo, directories);

          // Act
          const ran = tryRunGitWithExit(['-C', gitRepo, 'sparse-checkout', 'set', 'keep'], {
            env: env(),
          });
          const result = await sparseCheckoutSet(createNodeContext({ workDir: tsgitRepo }), {
            patterns: ['keep'],
            cone: true,
          });

          // Assert
          expect(ran.exitCode).toBe(0);
          expect(result.untrackedDirectories).toEqual(keptDirectories(ran.stderr));
        });
      });
    },
  );
});
