/**
 * Cross-tool interop — `stash` retires an out-of-pattern file whose skip-worktree bit is
 * cleared, as git does: a push removes it from the work tree and marks it skip-worktree, and an
 * apply that changes it leaves it absent at HEAD's blob. Run under both `core.ignorecase` values.
 *
 * @proves
 *   surface:        stash
 *   bucket:         cross-tool-interop
 *   unique:         stash push and apply retire a clean out-of-pattern file without the skip-worktree bit as git does
 *   interopSurface: stash
 */
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm as removeTree,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/index.js';
import { stashApply, stashPush } from '../../src/application/commands/stash.js';
import { TsgitError } from '../../src/domain/error.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const PINNED_DATE = '@1700000000 +0000';

const COMMITTED: Readonly<Record<string, string>> = {
  'a/f': 'base\n',
  'a/g': 'g\n',
  'b/f': 'b\n',
};

const writeFiles = async (repo: string, files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), body);
  }
};

const gitIn = (repo: string, args: ReadonlyArray<string>): string =>
  runGit(['-C', repo, ...args], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: PINNED_DATE, GIT_COMMITTER_DATE: PINNED_DATE },
  });

const baseRepo = async (repo: string, ignorecase: string): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'core.ignorecase', ignorecase]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
  await writeFiles(repo, COMMITTED);
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', 'c']);
  gitIn(repo, ['sparse-checkout', 'set', '--cone', 'b']);
  gitIn(repo, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
};

/** A stash holding "a/f" = st, then the cone re-applied so "a/f" is absent and skip-worktree. */
const stashOfOutOfPattern = async (repo: string): Promise<void> => {
  await baseRepo(repo, repo.endsWith('-ic') ? 'true' : 'false');
  gitIn(repo, ['update-index', '--no-skip-worktree', 'a/f']);
  await writeFiles(repo, { 'a/f': 'st\n' });
  gitIn(repo, ['stash']);
  gitIn(repo, ['sparse-checkout', 'reapply']);
  await removeTree(path.join(repo, 'a/f'), { force: true });
  gitIn(repo, ['update-index', '--skip-worktree', 'a/f']);
};

const present = async (repo: string, body: string): Promise<void> => {
  await writeFiles(repo, { 'a/f': body });
  gitIn(repo, ['update-index', '--no-skip-worktree', 'a/f']);
};

const snapshotOf = async (repo: string) => ({
  tags: gitIn(repo, ['ls-files', '-t', '-s']),
  af: existsSync(path.join(repo, 'a/f')) ? await readFile(path.join(repo, 'a/f'), 'utf8') : null,
});

interface Row {
  readonly label: string;
  readonly seed: (repo: string) => Promise<void>;
  readonly verb: 'apply' | 'push';
}

const ROWS: ReadonlyArray<Row> = [
  {
    label: 'apply of a stash changing a/f with a/f absent and skip-worktree',
    seed: stashOfOutOfPattern,
    verb: 'apply',
  },
  {
    label: 'apply of a stash changing a/f with a/f present at the base blob',
    seed: async (repo) => {
      await stashOfOutOfPattern(repo);
      await present(repo, 'base\n');
    },
    verb: 'apply',
  },
  {
    label: 'apply of a stash changing a/f with a/f present and edited',
    seed: async (repo) => {
      await stashOfOutOfPattern(repo);
      await present(repo, 'hi\n');
    },
    verb: 'apply',
  },
  {
    label: 'push with a/f present and edited',
    seed: async (repo) => {
      await baseRepo(repo, repo.endsWith('-ic') ? 'true' : 'false');
      await present(repo, 'hi\n');
    },
    verb: 'push',
  },
  {
    label: 'push with an in-pattern change and a/f present at the base blob',
    seed: async (repo) => {
      await baseRepo(repo, repo.endsWith('-ic') ? 'true' : 'false');
      await present(repo, 'base\n');
      await writeFiles(repo, { 'b/f': 'b2\n' });
    },
    verb: 'push',
  },
];

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'stash over out-of-pattern files without the skip-worktree bit',
  () => {
    let root = '';
    let counter = 0;

    beforeAll(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-stash-present-')));
    });

    afterAll(async () => {
      await removeTree(root, { recursive: true, force: true });
    });

    describe.each([
      ['false', ''],
      ['true', '-ic'],
    ])('with core.ignorecase=%s', (_ignorecase, suffix) => {
      describe.each(ROWS)('Given $label', ({ seed, verb }) => {
        describe(`When git and tsgit stash ${verb}`, () => {
          it('Then both leave the same index tags and a/f, and agree on the outcome', async () => {
            // Arrange
            counter += 1;
            const gitRepo = path.join(root, `git-${counter}${suffix}`);
            const tsgitRepo = path.join(root, `tsgit-${counter}${suffix}`);
            await seed(gitRepo);
            await seed(tsgitRepo);
            const ctx = createNodeContext({ workDir: tsgitRepo });

            // Act
            const gitRun = tryRunGitWithExit(['-C', gitRepo, 'stash', verb, '-q']);
            const outcome = await (verb === 'apply'
              ? stashApply(ctx, {})
              : stashPush(ctx, {})
            ).then(
              (r) => r.kind,
              (e: unknown) => (e instanceof TsgitError ? e.data.code : 'unexpected'),
            );

            // Assert
            const refused = gitRun.exitCode !== 0;
            expect(outcome === 'STASH_APPLY_WOULD_OVERWRITE').toBe(refused);
            expect(await snapshotOf(tsgitRepo)).toEqual(await snapshotOf(gitRepo));
            if (verb === 'push')
              expect(gitIn(tsgitRepo, ['rev-parse', 'refs/stash^{tree}'])).toBe(
                gitIn(gitRepo, ['rev-parse', 'refs/stash^{tree}']),
              );
          });
        });
      });
    });
  },
);

/** A stash deleting "a/f", over a commit that edits it: the conflict keeps our file. */
const stashDeletingKept = async (repo: string): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
  await writeFiles(repo, COMMITTED);
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', 'c']);
  gitIn(repo, ['rm', '-q', 'a/f']);
  gitIn(repo, ['stash']);
  await writeFiles(repo, { 'a/f': 'ours\n' });
  gitIn(repo, ['commit', '-qam', 'ours']);
};

describe.skipIf(!GIT_AVAILABLE)('stash apply over a kept skip-worktree file', () => {
  let root = '';

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-stash-kept-')));
  });

  afterAll(async () => {
    await removeTree(root, { recursive: true, force: true });
  });

  describe.each([
    {
      label: 'marked by hand with no sparse checkout',
      name: 'hand',
      hide: (repo: string) => gitIn(repo, ['update-index', '--skip-worktree', 'a/f']),
    },
    {
      label: 'outside the patterns, where files are expected',
      name: 'outside',
      hide: (repo: string) => {
        gitIn(repo, ['sparse-checkout', 'set', '--cone', 'b']);
        gitIn(repo, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
      },
    },
  ])('Given an edited file $label', ({ name, hide }) => {
    describe('When git and tsgit apply a stash deleting it', () => {
      it('Then both stop on the conflict with our blob written over the edit', async () => {
        // Arrange
        const gitRepo = path.join(root, `git-${name}`);
        const tsgitRepo = path.join(root, `tsgit-${name}`);
        for (const repo of [gitRepo, tsgitRepo]) {
          await stashDeletingKept(repo);
          hide(repo);
          await writeFiles(repo, { 'a/f': 'edited\n' });
        }
        const sut = stashApply;

        // Act
        const gitRun = tryRunGitWithExit(['-C', gitRepo, 'stash', 'apply', '-q']);
        const result = await sut(createNodeContext({ workDir: tsgitRepo }), {});

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect(result.kind).toBe('conflict');
        const left = await snapshotOf(gitRepo);
        expect(left.af).toBe('ours\n');
        expect(await snapshotOf(tsgitRepo)).toEqual(left);
      });
    });
  });

  describe('Given a directory standing at a file marked by hand with no sparse checkout', () => {
    describe('When git and tsgit apply a stash deleting the file', () => {
      it('Then both delete the directory and write our blob', async () => {
        // Arrange
        const gitRepo = path.join(root, 'git-directory');
        const tsgitRepo = path.join(root, 'tsgit-directory');
        for (const repo of [gitRepo, tsgitRepo]) {
          await stashDeletingKept(repo);
          gitIn(repo, ['update-index', '--skip-worktree', 'a/f']);
          await removeTree(path.join(repo, 'a/f'));
          await writeFiles(repo, { 'a/f/u': 'mine\n' });
        }
        const sut = stashApply;

        // Act
        const gitRun = tryRunGitWithExit(['-C', gitRepo, 'stash', 'apply', '-q']);
        const result = await sut(createNodeContext({ workDir: tsgitRepo }), {});

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect(result.kind).toBe('conflict');
        const left = await snapshotOf(gitRepo);
        expect(left.af).toBe('ours\n');
        expect(await snapshotOf(tsgitRepo)).toEqual(left);
      });
    });
  });
});

const NON_CONE_FILES: Readonly<Record<string, string>> = {
  'top.txt': 't\n',
  'd0/keep': 'k\n',
  'd0/s0': 's\n',
  'd0/s1': 's\n',
  'd1/keep': 'k\n',
  'd1/s0': 's\n',
  'd1/s1': 's\n',
};

interface NonConeSetup {
  readonly files: Readonly<Record<string, string>>;
  readonly patterns: string;
}

const SIBLINGS: NonConeSetup = { files: NON_CONE_FILES, patterns: '/*\n!/d*/s*\n' };

const nonConeRepo = async (repo: string, setup: NonConeSetup = SIBLINGS): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
  await writeFiles(repo, setup.files);
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', 'c']);
  gitIn(repo, ['config', 'core.sparseCheckout', 'true']);
  gitIn(repo, ['config', 'core.sparseCheckoutCone', 'false']);
  await writeFile(path.join(repo, '.git/info/sparse-checkout'), setup.patterns);
  gitIn(repo, ['read-tree', '-mu', 'HEAD']);
  await writeFiles(repo, { 'top.txt': 'changed\n' });
};

const listDisk = async (repo: string): Promise<ReadonlyArray<string>> =>
  (await readdir(repo, { recursive: true })).filter((n) => !n.startsWith('.git')).sort();

const nonConeSnapshot = async (repo: string) => ({
  tags: gitIn(repo, ['-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-t']),
  disk: await listDisk(repo),
});

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'stash over a non-cone sparse checkout',
  () => {
    let root = '';

    beforeAll(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-stash-non-cone-')));
    });

    afterAll(async () => {
      await removeTree(root, { recursive: true, force: true });
    });

    describe('Given in-pattern files beside out-of-pattern siblings in one directory', () => {
      describe.each(['push', 'pop'] as const)('When git and tsgit stash %s', (verb) => {
        it('Then both leave the same index tags and the same files on disk', async () => {
          // Arrange
          const gitRepo = path.join(root, `git-${verb}`);
          const tsgitRepo = path.join(root, `tsgit-${verb}`);
          await nonConeRepo(gitRepo);
          await nonConeRepo(tsgitRepo);
          gitIn(gitRepo, ['stash', 'push', '-q']);
          if (verb === 'pop') gitIn(gitRepo, ['stash', 'pop', '-q']);
          const ctx = createNodeContext({ workDir: tsgitRepo });
          if (verb === 'pop') await stashPush(ctx, {});

          // Act
          const sut = verb === 'pop' ? stashApply : stashPush;
          await sut(ctx, {});

          // Assert
          const actual = await nonConeSnapshot(tsgitRepo);
          expect(actual).toEqual(await nonConeSnapshot(gitRepo));
          expect(actual.disk).toContain('d0/keep');
        });
      });
    });

    describe('Given "*" then "!x/" over files beneath the negated directory', () => {
      describe('When git and tsgit stash push', () => {
        it('Then both keep x/f and x/y/g on disk with the same index tags', async () => {
          // Arrange
          const setup: NonConeSetup = {
            files: { 'top.txt': 't\n', 'x/f': 'f\n', 'x/y/g': 'g\n' },
            patterns: '*\n!x/\n',
          };
          const gitRepo = path.join(root, 'git-star');
          const tsgitRepo = path.join(root, 'tsgit-star');
          await nonConeRepo(gitRepo, setup);
          await nonConeRepo(tsgitRepo, setup);
          gitIn(gitRepo, ['stash', 'push', '-q']);
          const ctx = createNodeContext({ workDir: tsgitRepo });

          // Act
          const sut = stashPush;
          await sut(ctx, {});

          // Assert
          const actual = await nonConeSnapshot(tsgitRepo);
          expect(actual).toEqual(await nonConeSnapshot(gitRepo));
          expect(actual.disk).toEqual(expect.arrayContaining(['x/f', 'x/y/g']));
        });
      });
    });
  },
);
