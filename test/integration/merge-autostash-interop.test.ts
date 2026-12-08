/**
 * Cross-tool `merge --autostash` interop: both tools stash a dirty tree under a
 * pinned clock (byte-identical stash commits) as `MERGE_AUTOSTASH`, then
 * re-apply it when the merge concludes, commits, aborts or no strategy handles
 * it, keep it when the merge dies on an unknown `-X`, or file it in the stash
 * list when a hard reset drops the merge state.
 *
 * @writes
 *   surface: branch-state
 *   kind:    byte-identical
 *   format:  git-merge-state-files
 *
 * @proves
 *   surface:        merge, merge.abort, commit, reset
 *   bucket:         cross-tool-interop
 *   unique:         a --autostash merge stashes into MERGE_AUTOSTASH and re-applies, or saves, it at the same points git does
 *   interopSurface: mergeState, reflog
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { mergeAbort } from '../../src/application/commands/abort-merge.js';
import { add } from '../../src/application/commands/add.js';
import { commit } from '../../src/application/commands/commit.js';
import { mergeRun } from '../../src/application/commands/merge.js';
import { reset } from '../../src/application/commands/reset.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, git, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const EPOCH = 1_700_000_000;
const IDENTITY = { name: 't', email: 't@t', timestamp: EPOCH, timezoneOffset: '+0000' };
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
};

let root: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, body: string): void => {
  writeFileSync(path.join(dir, file), body);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', `${file} ${body.trim()}`);
};

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-merge-autostash-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

type Shape = 'fast-forward' | 'clean' | 'conflict' | 'mode-only' | 'mode-only-driver';

/** side rewrites f; main stays (fast-forward), adds g (clean) or rewrites f (conflict); u is dirtied. */
const shape = (dir: string, kind: Shape): void => {
  commitFile(dir, 'f', 'base\n');
  commitFile(dir, 'u', 'u\n');
  dated(dir, 'checkout', '-q', '-b', 'side');
  commitFile(dir, 'f', 'side\n');
  dated(dir, 'checkout', '-q', 'main');
  if (kind === 'clean') commitFile(dir, 'g', 'main\n');
  if (kind === 'conflict') commitFile(dir, 'f', 'main\n');
  writeFileSync(path.join(dir, 'u'), 'dirty\n');
};

const BINARY_BASE = Buffer.from([0, 98, 97, 115, 101, 10]);
const BINARY_DIRTY = Buffer.from([0, 100, 105, 114, 116, 121, 10]);

/** side makes the binary f executable; main adds g; the work tree holds a binary edit of f. */
const modeOnlyShape = (dir: string, kind: Shape): void => {
  if (kind === 'mode-only-driver') {
    writeFileSync(path.join(dir, '.gitattributes'), 'f merge=custom\n');
    dated(dir, 'config', 'merge.custom.driver', 'touch driver-ran');
    dated(dir, 'add', '.gitattributes');
    dated(dir, 'commit', '-q', '-m', 'attributes');
  }
  writeFileSync(path.join(dir, 'f'), BINARY_BASE);
  dated(dir, 'add', 'f');
  dated(dir, 'commit', '-q', '-m', 'f base');
  dated(dir, 'checkout', '-q', '-b', 'side');
  chmodSync(path.join(dir, 'f'), 0o755);
  dated(dir, 'update-index', '--chmod=+x', 'f');
  dated(dir, 'commit', '-q', '-m', 'f executable');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'g', 'main\n');
  writeFileSync(path.join(dir, 'f'), BINARY_DIRTY);
};

const setUp = (label: string, kind: Shape) => {
  const dirs = {
    ours: path.join(root, `${label}-ours`),
    theirs: path.join(root, `${label}-theirs`),
  };
  for (const dir of [dirs.ours, dirs.theirs]) {
    runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
    dated(dir, 'config', 'user.name', 't');
    dated(dir, 'config', 'user.email', 't@t');
    if (kind === 'mode-only' || kind === 'mode-only-driver') modeOnlyShape(dir, kind);
    else shape(dir, kind);
  }
  return dirs;
};

const readGit = (dir: string, name: string): string | undefined => {
  const file = path.join(dir, '.git', name);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

const state = (dir: string) => ({
  log: git(dir, 'log', '--format=%H %P %s', 'HEAD'),
  stash: tryRunGitWithExit(['-C', dir, 'reflog', '--format=%H %gs', 'refs/stash']).stdout,
  autostash: readGit(dir, 'MERGE_AUTOSTASH'),
  mergeHead: readGit(dir, 'MERGE_HEAD'),
  status: git(dir, 'status', '--porcelain'),
  u: existsSync(path.join(dir, 'u')) ? readFileSync(path.join(dir, 'u'), 'utf8') : undefined,
  f: readFileSync(path.join(dir, 'f')).toString('latin1'),
  fMode: git(dir, 'ls-files', '-s', 'f'),
  unmerged: git(dir, 'ls-files', '-u'),
});

const tsgitAt = (dir: string): Context => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return createNodeContext({ workDir: dir });
};

const mergeBoth = async (dirs: { ours: string; theirs: string }): Promise<Context> => {
  tryRunGitWithExit(['-C', dirs.theirs, 'merge', '--autostash', 'side'], { env: DATED_ENV });
  const ctx = tsgitAt(dirs.ours);
  await mergeRun(ctx, { rev: 'side', autostash: true, author: IDENTITY, committer: IDENTITY });
  return ctx;
};

const GIT_FATAL_EXIT = 128;

/** An intent-to-add entry git cannot stash. */
const markIntentToAdd = (dir: string): void => {
  writeFileSync(path.join(dir, 'e'), 'e\n');
  dated(dir, 'add', '-N', 'e');
};

const refusalOf = async (thunk: () => Promise<unknown>): Promise<unknown> => {
  try {
    await thunk();
  } catch (err) {
    return (err as { data: unknown }).data;
  }
  return undefined;
};

const kept = (dir: string) => ({
  head: git(dir, 'rev-parse', 'HEAD'),
  stash: git(dir, 'stash', 'list'),
  index: git(dir, 'ls-files', '-s'),
});

describe.skipIf(!GIT_AVAILABLE)('merge --autostash interop', () => {
  describe('Given an intent-to-add entry, When both tools merge with autostash', () => {
    it('Then both refuse to autostash on that path and keep HEAD, stash and index', async () => {
      // Arrange
      const dirs = setUp('merge-intent-to-add', 'clean');
      markIntentToAdd(dirs.ours);
      markIntentToAdd(dirs.theirs);
      const sut = mergeRun;

      // Act
      const expected = tryRunGitWithExit(['-C', dirs.theirs, 'merge', '--autostash', 'side'], {
        env: DATED_ENV,
      });
      const data = await refusalOf(() =>
        sut(tsgitAt(dirs.ours), { rev: 'side', autostash: true, author: IDENTITY }),
      );

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain('Cannot autostash');
      expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY', localChanges: ['e'] });
      expect(kept(dirs.ours)).toEqual(kept(dirs.theirs));
    });
  });

  describe.each([{ kind: 'mode-only' as const }, { kind: 'mode-only-driver' as const }])(
    'Given a binary edit and an upstream that only made it executable, with $kind',
    ({ kind }) => {
      describe('When both tools merge with autostash', () => {
        it.skipIf(process.platform === 'win32')(
          'Then the stash and the refs agree, no stage 1-3 is left and no driver ran',
          async () => {
            // Arrange
            const dirs = setUp(`merge-${kind}`, kind);
            const sut = mergeBoth;

            // Act
            await sut(dirs);

            // Assert
            expect(state(dirs.ours)).toEqual(state(dirs.theirs));
            expect(state(dirs.ours).unmerged).toBe('');
            expect(existsSync(path.join(dirs.ours, 'driver-ran'))).toBe(false);
          },
        );
      });
    },
  );

  describe.each([
    { kind: 'fast-forward' as const },
    { kind: 'clean' as const },
    { kind: 'conflict' as const },
  ])('Given a dirty tree and a $kind merge', ({ kind }) => {
    describe('When both tools merge with autostash', () => {
      it('Then the stash, its re-apply or keeping, and the refs agree', async () => {
        // Arrange
        const dirs = setUp(`merge-${kind}`, kind);
        const sut = mergeBoth;

        // Act
        await sut(dirs);

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });

  describe.each([
    {
      label: 'an option no strategy parses',
      kind: 'clean' as const,
      gitArgs: ['-X', 'bogus'],
      input: { strategyOptions: ['bogus'] },
    },
    {
      label: 'the only strategy failing',
      kind: 'conflict' as const,
      gitArgs: ['-s', 'resolve', '-X', 'ours'],
      input: { strategy: 'resolve', strategyOptions: ['ours'] },
    },
  ])(
    'Given a dirty tree and an autostash merge refused by $label',
    ({ label, kind, gitArgs, input }) => {
      describe('When both tools merge', () => {
        it('Then the autostash is kept or re-applied as git does', async () => {
          // Arrange
          const dirs = setUp(`merge-refused-${label.split(' ').at(-1)}`, kind);
          tryRunGitWithExit(['-C', dirs.theirs, 'merge', '--autostash', ...gitArgs, 'side'], {
            env: DATED_ENV,
          });
          const sut = mergeRun;

          // Act
          await sut(tsgitAt(dirs.ours), { rev: 'side', autostash: true, ...input }).catch(
            () => undefined,
          );

          // Assert
          expect(state(dirs.ours)).toEqual(state(dirs.theirs));
        });
      });
    },
  );

  describe.each([
    {
      label: 'the resolution is committed',
      git: (dir: string) => {
        writeFileSync(path.join(dir, 'f'), 'resolved\n');
        dated(dir, 'add', 'f');
        dated(dir, 'commit', '-q', '-m', 'merged');
      },
      tsgit: async (ctx: Context, dir: string) => {
        writeFileSync(path.join(dir, 'f'), 'resolved\n');
        await add(ctx, ['f']);
        await commit(ctx, { message: 'merged', author: IDENTITY, committer: IDENTITY });
      },
    },
    {
      label: 'the merge is aborted',
      git: (dir: string) => void dated(dir, 'merge', '--abort'),
      tsgit: async (ctx: Context) => void (await mergeAbort(ctx)),
    },
    {
      label: 'the tree is hard-reset',
      git: (dir: string) => void dated(dir, 'reset', '-q', '--hard'),
      tsgit: async (ctx: Context) => void (await reset(ctx, { mode: 'hard', rev: 'HEAD' })),
    },
  ])('Given an autostash merge stopped on a conflict', ({ label, git: gitStep, tsgit }) => {
    describe(`When ${label} by both tools`, () => {
      it('Then the autostash ends up in the same place', async () => {
        // Arrange
        const dirs = setUp(`merge-end-${label.split(' ').at(-1)}`, 'conflict');
        const ctx = await mergeBoth(dirs);
        const sut = tsgit;

        // Act
        gitStep(dirs.theirs);
        await sut(ctx, dirs.ours);

        // Assert
        expect(state(dirs.ours)).toEqual(state(dirs.theirs));
      });
    });
  });
});
