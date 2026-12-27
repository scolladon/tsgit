/**
 * Cross-tool interop — `describe`. Builds a small set of repositories with
 * canonical git (deterministic dates, signing off), then reconstructs git's
 * `describe` line from tsgit's structured `DescribeResult` and asserts it is
 * identical to real `git describe`. Faithfulness is pinned on the DATA (selected
 * tag, exact distance, refusal conditions) — the library emits no line of its own.
 *
 * Repos are built once in `beforeAll` (mirroring `show-interop`) to keep the git
 * subprocess count low; most assertions reuse the rich shared repo.
 *
 * @proves
 *   surface:        describe
 *   bucket:         cross-tool-interop
 *   unique:         tsgit's describe data reconstructs canonical `git describe`
 *   interopSurface: describe
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  type DescribeOptions,
  type DescribeResult,
  describe as describeCmd,
} from '../../src/application/commands/describe.js';
import type { TsgitError } from '../../src/domain/error.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, git, runGit, runGitEnv, tryRunGit } from './interop-helpers.js';

type NamePatterns = Pick<DescribeOptions, 'match' | 'exclude'>;

const ABBREV = 7;
const SETUP_TIMEOUT = 60_000;

const datedEnv = (epoch: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A U Thor',
  GIT_AUTHOR_EMAIL: 'author@example.com',
  GIT_AUTHOR_DATE: `${epoch} +0000`,
  GIT_COMMITTER_NAME: 'A U Thor',
  GIT_COMMITTER_EMAIL: 'author@example.com',
  GIT_COMMITTER_DATE: `${epoch} +0000`,
});

/** Reconstruct git's default `describe` line from tsgit's structured data. */
const render = (r: DescribeResult): string => {
  const core =
    r.tag === undefined
      ? r.oid.slice(0, ABBREV)
      : r.exact
        ? r.name
        : `${r.name}-${r.distance}-g${r.oid.slice(0, ABBREV)}`;
  return r.dirty ? `${core}-dirty` : core;
};

/** Reconstruct git's `--long` line (suffix always present). */
const renderLong = (r: DescribeResult): string =>
  `${r.name}-${r.distance}-g${r.oid.slice(0, ABBREV)}`;

let clock = 1_700_000_000;

const makeRepo = async (slug: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `tsgit-describe-${slug}-`));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'A U Thor');
  git(dir, 'config', 'user.email', 'author@example.com');
  return dir;
};

const commitFile = async (dir: string, name: string): Promise<string> => {
  clock += 60;
  await writeFile(path.join(dir, `${name}.txt`), `${name}\n`);
  git(dir, 'add', '-A');
  runGit(['-C', dir, 'commit', '-q', '-m', name], { env: datedEnv(clock) });
  return git(dir, 'rev-parse', 'HEAD').trim();
};

const annotate = (dir: string, name: string, epoch: number): void => {
  runGit(['-C', dir, 'tag', '-a', name, '-m', `tag ${name}`], { env: datedEnv(epoch) });
};

const gitDescribe = (dir: string, ...args: string[]): string =>
  git(dir, 'describe', ...args).trim();

describe.skipIf(!GIT_AVAILABLE)('describe interop', () => {
  // A single rich repo carries the common assertions: c1 has two annotated tags
  // with different tagger dates (dedup) plus a lightweight tag; c2 has v2.0 and a
  // branch; c3 (HEAD) is untagged.
  let rich = '';
  let richCtx: Context;
  let c1 = '';
  let c2 = '';

  beforeAll(async () => {
    rich = await makeRepo('rich');
    richCtx = createNodeContext({ workDir: rich });
    c1 = await commitFile(rich, 'c1');
    annotate(rich, 'older', 1_700_001_000);
    annotate(rich, 'newer', 1_700_009_000);
    git(rich, 'tag', 'lw1');
    c2 = await commitFile(rich, 'c2');
    annotate(rich, 'v2.0', clock + 30);
    git(rich, 'branch', 'feat');
    await commitFile(rich, 'c3');
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(rich, { recursive: true, force: true });
  });

  const DESCRIBE_FLAG_MATRIX: ReadonlyArray<{
    label: string;
    run: () => Promise<DescribeResult>;
    gitArgs: () => readonly string[];
  }> = [
    { label: 'the nearest tag (no flags)', run: () => describeCmd(richCtx), gitArgs: () => [] },
    {
      label: 'a --match filter',
      run: () => describeCmd(richCtx, undefined, { match: 'v*' }),
      gitArgs: () => ['--match', 'v*'],
    },
    {
      label: '--tags',
      run: () => describeCmd(richCtx, undefined, { tags: true }),
      gitArgs: () => ['--tags'],
    },
    {
      label: '--all on a branch commit',
      run: () => describeCmd(richCtx, c2, { all: true }),
      gitArgs: () => ['--all', c2],
    },
  ];

  describe('Given the rich repo (two tags on c1, v2.0 + a feature branch on c2)', () => {
    describe('When describeCmd runs with each flag combination', () => {
      it.each(DESCRIBE_FLAG_MATRIX)(
        'Then $label matches git describe',
        async ({ run, gitArgs }) => {
          // Arrange & Act
          const result = await run();

          // Assert
          expect(render(result)).toBe(gitDescribe(rich, ...gitArgs()));
        },
      );
    });
  });

  describe('Given a commit named by a tag, a branch, a remote-tracking ref and a note', () => {
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('namespaces');
      ctx = createNodeContext({ workDir: dir });
      await commitFile(dir, 'c');
      git(dir, 'tag', 't');
      git(dir, 'branch', '-m', 'main', 'b');
      git(dir, 'update-ref', 'refs/remotes/origin/r', 'HEAD');
      git(dir, 'update-ref', 'refs/notes/n', 'HEAD');
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const flagsOf = (patterns: NamePatterns): ReadonlyArray<string> =>
      (['match', 'exclude'] as const).flatMap((flag) =>
        [patterns[flag] ?? []].flat().flatMap((pattern) => [`--${flag}`, pattern]),
      );

    describe.each([
      { scope: '--all', options: { all: true } },
      { scope: '--tags', options: { tags: true } },
    ])('When git and tsgit each describe it with $scope and patterns', ({ scope, options }) => {
      it.each<NamePatterns>([
        { match: 'b' },
        { match: 'heads/b' },
        { match: 'refs/heads/b' },
        { match: 't' },
        { match: 'tags/t' },
        { match: 'origin/r' },
        { match: 'remotes/origin/r' },
        { match: 'n' },
        { match: 'notes/n' },
        { match: '*' },
        { exclude: 't' },
        { exclude: 'tags/t' },
        { exclude: ['t', 'b'] },
        { exclude: ['t', 'b', 'origin/r'] },
        { exclude: ['tags/*', 'heads/*', 'remotes/*', 'notes/*'] },
        { match: ['b', 'origin/*'], exclude: 'b' },
      ])('Then both name it alike, or both find no name: %o', async (patterns) => {
        // Arrange
        const theirs = tryRunGit(['-C', dir, 'describe', scope, ...flagsOf(patterns)]);
        const sut = describeCmd;

        // Act
        const result = await sut(ctx, undefined, { ...options, ...patterns }).then(
          render,
          (error: TsgitError) => error.data.code,
        );

        // Assert
        expect(result).toBe(theirs.ok ? theirs.stdout.trim() : 'NO_NAMES');
      });
    });
  });

  describe('Given the rich repo, When describeCmd runs with --long', () => {
    it('Then the --long line matches git describe --long', async () => {
      // Arrange & Act
      const result = await describeCmd(richCtx);

      // Assert
      expect(renderLong(result)).toBe(gitDescribe(rich, '--long'));
    });
  });

  describe('Given the rich repo, When describeCmd targets an exact commit with two same-commit tags', () => {
    it('Then an exact commit with two same-commit tags matches git (newer wins)', async () => {
      // Arrange & Act
      const result = await describeCmd(richCtx, c1);

      // Assert
      expect(result.exact).toBe(true);
      expect(render(result)).toBe(gitDescribe(rich, c1));
    });
  });

  describe('Given the rich repo, When describeCmd runs with exactMatch on an untagged HEAD', () => {
    it('Then exactMatch on an untagged HEAD co-refuses with git', async () => {
      // Arrange
      const gitResult = tryRunGit(['-C', rich, 'describe', '--exact-match']);
      let threw = false;

      // Act
      try {
        await describeCmd(richCtx, undefined, { exactMatch: true });
      } catch {
        threw = true;
      }

      // Assert
      expect(gitResult.ok).toBe(false);
      expect(threw).toBe(true);
    });
  });

  describe('Given a merge whose parents each carry a tag, When describeCmd runs with default and --first-parent', () => {
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('merge');
      ctx = createNodeContext({ workDir: dir });
      await commitFile(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'feat');
      await commitFile(dir, 'f1');
      annotate(dir, 'feat-tag', clock + 30);
      git(dir, 'checkout', '-q', 'main');
      await commitFile(dir, 'm1');
      annotate(dir, 'main-tag', clock + 30);
      clock += 60;
      runGit(['-C', dir, 'merge', '-q', '--no-ff', 'feat', '-m', 'merge feat'], {
        env: datedEnv(clock),
      });
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('Then default and --first-parent both match git', async () => {
      // Arrange & Act
      const defaultResult = await describeCmd(ctx);
      const firstParentResult = await describeCmd(ctx, undefined, { firstParent: true });

      // Assert
      expect(render(defaultResult)).toBe(gitDescribe(dir));
      expect(render(firstParentResult)).toBe(gitDescribe(dir, '--first-parent'));
    });
  });

  // The candidate cap changes which tag is reported: `side` sits on a newer-dated
  // commit (so the date-ordered walk meets it first) but is structurally farther
  // from HEAD, while `near` is older-dated yet nearer. git freezes the candidate
  // set the moment every name is collected, sorts on the frozen partial depths (a
  // `side`/`near` tie), breaks the tie on found order (`side` first), then
  // finalises the winner's depth — so BOTH the default and `--candidates=1`
  // reconstruct `git describe` exactly, keeping the farther, first-met `side`.
  describe('Given a newer-dated tag farther than an older nearer tag', () => {
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('candidate-cap');
      ctx = createNodeContext({ workDir: dir });
      const base = await commitFile(dir, 'base');
      await commitFile(dir, 'n1');
      await commitFile(dir, 'n2');
      annotate(dir, 'near', clock + 30);
      git(dir, 'checkout', '-q', '-b', 'side', base);
      await commitFile(dir, 's1');
      annotate(dir, 'side', clock + 30);
      git(dir, 'checkout', '-q', 'main');
      clock += 60;
      runGit(['-C', dir, 'merge', '-q', '--no-ff', 'side', '-m', 'merge side'], {
        env: datedEnv(clock),
      });
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    describe('When describeCmd runs with the default candidate budget', () => {
      it('Then default describe keeps the farther, first-met tag, matching git', async () => {
        // Arrange & Act
        const result = await describeCmd(ctx);

        // Assert
        expect(render(result)).toBe(gitDescribe(dir));
      });
    });

    describe('When describeCmd runs with --candidates=1', () => {
      it('Then --candidates=1 spends its slot on the farther (newer-found) tag, matching git', async () => {
        // Arrange & Act
        const result = await describeCmd(ctx, undefined, { candidates: 1 });

        // Assert
        expect(render(result)).toBe(gitDescribe(dir, '--candidates=1'));
      });
    });
  });

  // A tag behind a convergence: `ay` (newer) and `bee` (older) are equidistant
  // children of `p`; `old` sits two commits further back. git fires its
  // "covered path" early break at `p` and reports the first-met `ay` without ever
  // reaching `old`. tsgit omits that break (it cannot change the result), walking
  // the full set and even collecting `old` — yet still reports `ay` because `old`
  // is farther and never wins. This pins that omission against regression.
  describe('Given an annotated tag behind a merge convergence, When describeCmd runs with the default candidate budget', () => {
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('convergence');
      ctx = createNodeContext({ workDir: dir });
      await commitFile(dir, 'base');
      await commitFile(dir, 'cold');
      annotate(dir, 'old', clock + 30);
      const p = await commitFile(dir, 'cp');
      await commitFile(dir, 'bee');
      annotate(dir, 'bee', clock + 30);
      git(dir, 'checkout', '-q', '-b', 'topic', p);
      await commitFile(dir, 'cay');
      annotate(dir, 'ay', clock + 30);
      git(dir, 'checkout', '-q', 'main');
      clock += 60;
      runGit(['-C', dir, 'merge', '-q', '--no-ff', 'topic', '-m', 'merge topic'], {
        env: datedEnv(clock),
      });
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('Then default describe reports the nearest first-met tag, matching git', async () => {
      // Arrange & Act
      const result = await describeCmd(ctx);

      // Assert
      expect(render(result)).toBe(gitDescribe(dir));
    });
  });

  // Three tags where the candidate budget changes the answer: `t2` is met first
  // (newest) but `t1` is structurally nearer. With the full budget every name is
  // collected and the frozen sort picks the nearer `t1`; with one slot the walk
  // keeps the first-met `t2`. Both reconstruct real git exactly — pinning that the
  // budget, not only the total-name count, is faithfully load-bearing.
  describe('Given three tags where the candidate budget changes the result', () => {
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('budget');
      ctx = createNodeContext({ workDir: dir });
      const base = await commitFile(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'br0', base);
      const b0 = await commitFile(dir, 'b0');
      annotate(dir, 't0', clock + 5);
      git(dir, 'checkout', '-q', '-b', 'br1', b0);
      await commitFile(dir, 'b1a');
      await commitFile(dir, 'b1b');
      annotate(dir, 't1', clock + 5);
      git(dir, 'checkout', '-q', '-b', 'br2', base);
      await commitFile(dir, 'b2a');
      await commitFile(dir, 'b2b');
      annotate(dir, 't2', clock + 5);
      git(dir, 'checkout', '-q', 'main');
      clock += 60;
      runGit(['-C', dir, 'merge', '-q', '--no-ff', 'br2', 'br1', '-m', 'merge'], {
        env: datedEnv(clock),
      });
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    describe('When describeCmd runs with the full candidate budget', () => {
      it('Then the full budget keeps the nearer later-met tag, matching git', async () => {
        // Arrange & Act
        const result = await describeCmd(ctx);

        // Assert
        expect(render(result)).toBe(gitDescribe(dir));
      });
    });

    describe('When describeCmd runs with --candidates=1', () => {
      it('Then a single slot keeps the first-met tag instead, matching git', async () => {
        // Arrange & Act
        const result = await describeCmd(ctx, undefined, { candidates: 1 });

        // Assert
        expect(render(result)).toBe(gitDescribe(dir, '--candidates=1'));
      });
    });
  });

  describe('Given a repository with no tags', () => {
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('no-tags');
      ctx = createNodeContext({ workDir: dir });
      await commitFile(dir, 'c1');
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    describe('When describeCmd runs with --always', () => {
      it('Then --always reconstructs git describe --always', async () => {
        // Arrange & Act
        const result = await describeCmd(ctx, undefined, { always: true });

        // Assert
        expect(result.tag).toBeUndefined();
        expect(render(result)).toBe(gitDescribe(dir, '--always'));
      });
    });

    describe('When describeCmd runs without --always', () => {
      it('Then describe co-refuses with git (no --always)', async () => {
        // Arrange
        const gitResult = tryRunGit(['-C', dir, 'describe']);
        let threw = false;

        // Act
        try {
          await describeCmd(ctx);
        } catch {
          threw = true;
        }

        // Assert
        expect(gitResult.ok).toBe(false);
        expect(threw).toBe(true);
      });
    });
  });

  interface DirtyStateFixture {
    readonly dir: string;
    readonly ctx: Context;
  }

  const DIRTY_STATE_MATRIX: ReadonlyArray<{
    label: string;
    expectedDirty: boolean;
    build: () => Promise<DirtyStateFixture>;
  }> = [
    {
      label: 'a clean tree has no dirty mark',
      expectedDirty: false,
      build: async () => {
        const dir = await makeRepo('dirty-clean');
        const ctx = createNodeContext({ workDir: dir });
        await commitFile(dir, 'c1');
        annotate(dir, 'v1.0', clock + 30);
        return { dir, ctx };
      },
    },
    {
      label: 'a tracked change reconstructs git describe --dirty',
      expectedDirty: true,
      build: async () => {
        const dir = await makeRepo('dirty-tracked');
        const ctx = createNodeContext({ workDir: dir });
        await commitFile(dir, 'c1');
        annotate(dir, 'v1.0', clock + 30);
        await writeFile(path.join(dir, 'c1.txt'), 'changed\n');
        return { dir, ctx };
      },
    },
    {
      // Stage (not just touch) the change — the working tree matches the index, so
      // only the staged column is dirty. git's `--dirty` (diff-index HEAD) agrees.
      label: 'a staged-only change reconstructs git describe --dirty',
      expectedDirty: true,
      build: async () => {
        const dir = await makeRepo('dirty-staged');
        const ctx = createNodeContext({ workDir: dir });
        await commitFile(dir, 'c1');
        annotate(dir, 'v1.0', clock + 30);
        await writeFile(path.join(dir, 'c1.txt'), 'changed\n');
        git(dir, 'add', 'c1.txt');
        return { dir, ctx };
      },
    },
    {
      // A mid-merge index (stage 1/2/3 entries) is dirty per git's diff-index HEAD,
      // even though no path appears in the staged or working-tree columns.
      label: 'a conflicted (mid-merge) index reconstructs git describe --dirty',
      expectedDirty: true,
      build: async () => {
        const dir = await makeRepo('dirty-conflict');
        const ctx = createNodeContext({ workDir: dir });
        await writeFile(path.join(dir, 'f.txt'), 'shared\n');
        git(dir, 'add', '-A');
        runGit(['-C', dir, 'commit', '-q', '-m', 'base'], { env: datedEnv(clock) });
        annotate(dir, 'v1.0', clock + 30);
        git(dir, 'checkout', '-q', '-b', 'feature');
        await writeFile(path.join(dir, 'f.txt'), 'theirs\n');
        git(dir, 'add', '-A');
        runGit(['-C', dir, 'commit', '-q', '-m', 'feature'], { env: datedEnv(clock + 60) });
        git(dir, 'checkout', '-q', 'main');
        await writeFile(path.join(dir, 'f.txt'), 'ours\n');
        git(dir, 'add', '-A');
        runGit(['-C', dir, 'commit', '-q', '-m', 'on-main'], { env: datedEnv(clock + 120) });
        tryRunGit(['-C', dir, 'merge', 'feature'], { env: datedEnv(clock + 180) });
        return { dir, ctx };
      },
    },
  ];

  describe('Given a repository state that determines the --dirty mark, When describeCmd runs with --dirty', () => {
    it.each(DIRTY_STATE_MATRIX)(
      'Then $label',
      async ({ expectedDirty, build }) => {
        // Arrange
        const { dir, ctx } = await build();
        try {
          // Act
          const result = await describeCmd(ctx, undefined, { dirty: true });

          // Assert
          expect(result.dirty).toBe(expectedDirty);
          expect(render(result)).toBe(gitDescribe(dir, '--dirty'));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
      SETUP_TIMEOUT,
    );
  });
  describe('Given tags v1.0 (annotated) and w2 (light) on c1 and v1/rc1 (annotated) on c2', () => {
    const NO_NAMES_STDERR = 'No names found, cannot describe anything.';
    let dir = '';
    let ctx: Context;

    beforeAll(async () => {
      dir = await makeRepo('dialect');
      await commitFile(dir, 'c1');
      annotate(dir, 'v1.0', clock + 30);
      git(dir, 'tag', 'w2');
      await commitFile(dir, 'c2');
      annotate(dir, 'v1/rc1', clock + 30);
      await commitFile(dir, 'c3');
      ctx = createNodeContext({ workDir: dir });
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const PATTERN_ROWS: ReadonlyArray<{
      label: string;
      match?: string;
      exclude?: string;
      tags: boolean;
    }> = [
      { label: 'no pattern', tags: true },
      { label: "--match 'v*'", match: 'v*', tags: true },
      { label: "--match 'v[0-9].*'", match: 'v[0-9].*', tags: true },
      { label: "--match 'v1?rc1'", match: 'v1?rc1', tags: true },
      { label: "--match 'v1\\.*'", match: 'v1\\.*', tags: true },
      { label: "--match 'v1\\/*'", match: 'v1\\/*', tags: true },
      { label: "--match '[v]1.0'", match: '[v]1.0', tags: true },
      { label: "--match 'v*' --exclude 'v1/*'", match: 'v*', exclude: 'v1/*', tags: true },
      { label: "--match 'v*' --exclude 'v1*'", match: 'v*', exclude: 'v1*', tags: true },
      { label: "--match 'v1['", match: 'v1[', tags: true },
      { label: "--match 'v1\\'", match: 'v1\\', tags: true },
      { label: "--match '*/*'", match: '*/*', tags: true },
      { label: "--match 'refs/tags/v*'", match: 'refs/tags/v*', tags: true },
      { label: "annotated only --match 'v*'", match: 'v*', tags: false },
    ];

    describe('When describeCmd runs with a --match / --exclude pattern', () => {
      it.each(PATTERN_ROWS)('Then $label agrees with git describe', async (row) => {
        // Arrange
        const gitArgs = [
          'describe',
          ...(row.tags ? ['--tags'] : []),
          '--abbrev=0',
          ...(row.match === undefined ? [] : ['--match', row.match]),
          ...(row.exclude === undefined ? [] : ['--exclude', row.exclude]),
        ];
        const gitResult = tryRunGit(['-C', dir, ...gitArgs]);

        // Act
        const outcome = await describeCmd(ctx, undefined, {
          tags: row.tags,
          ...(row.match === undefined ? {} : { match: row.match }),
          ...(row.exclude === undefined ? {} : { exclude: row.exclude }),
        }).then(
          (r) => ({ name: r.name, code: undefined }),
          (e: { data?: { code?: string } }) => ({ name: undefined, code: e.data?.code }),
        );

        // Assert
        if (gitResult.ok) {
          expect(outcome).toEqual({ name: gitResult.stdout.trim(), code: undefined });
          return;
        }
        expect(gitResult.stderr).toContain(NO_NAMES_STDERR);
        expect(outcome).toEqual({ name: undefined, code: 'NO_NAMES' });
      });
    });
  });
});
