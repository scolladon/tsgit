/**
 * Cross-tool interop — `status` rename pairing in the staged column. Builds repos with
 * canonical git (isolated env, signing off), reconstructs git's DEFAULT
 * `git status --porcelain` and `--porcelain=v2` from tsgit's structured records (renamed
 * and copied kinds plus `origin`) and asserts the reconstruction equals real git.
 *
 * @proves
 *   surface:        status
 *   bucket:         cross-tool-interop
 *   unique:         tsgit pairs staged renames as git's status does
 *   interopSurface: status
 */
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  type ChangedPath,
  type ChangeKind,
  type StatusResult,
  status as statusCmd,
} from '../../src/application/commands/status.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, git, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const SETUP_TIMEOUT = 60_000;
let clock = 1_700_000_000;
const createdDirs: string[] = [];

const datedEnv = (): NodeJS.ProcessEnv => {
  clock += 60;
  return {
    ...runGitEnv(),
    GIT_AUTHOR_NAME: 'A U Thor',
    GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_AUTHOR_DATE: `${clock} +0000`,
    GIT_COMMITTER_NAME: 'A U Thor',
    GIT_COMMITTER_EMAIL: 'author@example.com',
    GIT_COMMITTER_DATE: `${clock} +0000`,
  };
};

const tenLines = (tag: string, changed = 0): string =>
  `${Array.from({ length: 10 }, (_, i) => `${i < changed ? 'changed' : tag}${i + 1}`).join('\n')}\n`;

/** A committed `c` and `f` (two different 10-line files) and `g` (`x\n`). */
const baseRepo = async (slug: string): Promise<{ dir: string; ctx: Context }> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `tsgit-status-renames-${slug}-`));
  createdDirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'A U Thor');
  git(dir, 'config', 'user.email', 'author@example.com');
  await writeFile(path.join(dir, 'c'), tenLines('c'));
  await writeFile(path.join(dir, 'f'), tenLines('f'));
  await writeFile(path.join(dir, 'g'), 'x\n');
  git(dir, 'add', '-A');
  runGit(['-C', dir, 'commit', '-q', '-m', 'base'], { env: datedEnv() });
  return { dir, ctx: createNodeContext({ workDir: dir }) };
};

const code = (kind: ChangeKind): string => {
  if (kind === 'added') return 'A';
  if (kind === 'deleted') return 'D';
  if (kind === 'type-changed') return 'T';
  if (kind === 'renamed') return 'R';
  if (kind === 'copied') return 'C';
  return 'M'; // 'modified' | 'mode-changed'
};

const ZERO_OID = '0'.repeat(40);

const byPath = (a: { path: string }, b: { path: string }): number => {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
};

const v1Line = (c: ChangedPath): string => {
  const xy = `${c.staged === undefined ? ' ' : code(c.staged)}${c.unstaged === undefined ? ' ' : code(c.unstaged)}`;
  return c.origin === undefined ? `${xy} ${c.path}` : `${xy} ${c.origin.path} -> ${c.path}`;
};

const reconstruct = (s: StatusResult): string => {
  const lines = [...s.changes].sort(byPath).map(v1Line);
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
};

const submoduleField = (c: ChangedPath): string => {
  if (c.submodule === undefined) return 'N...';
  const { commitChanged, trackedChanges, untrackedChanges } = c.submodule;
  return `S${commitChanged ? 'C' : '.'}${trackedChanges ? 'M' : '.'}${untrackedChanges ? 'U' : '.'}`;
};

const renameLetter = (c: ChangedPath, origin: NonNullable<ChangedPath['origin']>): string => {
  const column = c.staged === 'renamed' || c.staged === 'copied' ? c.staged : c.unstaged;
  return `${column === 'copied' ? 'C' : 'R'}${origin.score}`;
};

const v2Line = (c: ChangedPath): string => {
  const xy = `${c.staged === undefined ? '.' : code(c.staged)}${c.unstaged === undefined ? '.' : code(c.unstaged)}`;
  const modes = `${c.head?.mode ?? '000000'} ${c.index?.mode ?? '000000'} ${c.worktree?.mode ?? '000000'}`;
  const ids = `${c.head?.id ?? ZERO_OID} ${c.index?.id ?? ZERO_OID}`;
  const sub = submoduleField(c);
  if (c.origin === undefined) return `1 ${xy} ${sub} ${modes} ${ids} ${c.path}`;
  return `2 ${xy} ${sub} ${modes} ${ids} ${renameLetter(c, c.origin)} ${c.path}\t${c.origin.path}`;
};

const reconstructV2 = (s: StatusResult): string => {
  const lines = [...s.changes].sort(byPath).map(v2Line);
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
};

afterAll(async () => {
  await Promise.all(createdDirs.map((d) => rm(d, { recursive: true, force: true })));
});

interface RenameScenario {
  readonly label: string;
  readonly slug: string;
  readonly arrange: (dir: string) => Promise<void>;
}

const copyModifiedSource =
  (key: string) =>
  async (dir: string): Promise<void> => {
    git(dir, 'config', key, 'copies');
    await writeFile(path.join(dir, 'e'), tenLines('c'));
    await writeFile(path.join(dir, 'c'), `${tenLines('c')}more\n`);
    git(dir, 'add', 'c', 'e');
  };

const inexactRenamesUnder =
  (key: string, value: string) =>
  async (dir: string): Promise<void> => {
    git(dir, 'config', key, value);
    git(dir, 'mv', 'c', 'd');
    git(dir, 'mv', 'f', 'h');
    await writeFile(path.join(dir, 'd'), tenLines('c', 1));
    await writeFile(path.join(dir, 'h'), tenLines('f', 1));
    git(dir, 'add', 'd', 'h');
  };

const inexactRenamesUnderConfig =
  (fragment: string) =>
  async (dir: string): Promise<void> => {
    await appendFile(path.join(dir, '.git', 'config'), fragment);
    await inexactRenamesUnder('core.abbrev', '7')(dir);
  };

const RENAME_MATRIX: ReadonlyArray<RenameScenario> = [
  {
    label: 'a staged move',
    slug: 'mv',
    arrange: async (dir) => {
      git(dir, 'mv', 'c', 'd');
    },
  },
  {
    label: 'a staged move with 4 of 10 lines changed',
    slug: 'partial',
    arrange: async (dir) => {
      git(dir, 'mv', 'c', 'd');
      await writeFile(path.join(dir, 'd'), tenLines('c', 4));
      git(dir, 'add', 'd');
    },
  },
  {
    label: 'a staged move with 6 of 10 lines changed',
    slug: 'dissimilar',
    arrange: async (dir) => {
      git(dir, 'mv', 'c', 'd');
      await writeFile(path.join(dir, 'd'), tenLines('c', 6));
      git(dir, 'add', 'd');
    },
  },
  {
    label: 'a staged move edited in the work tree',
    slug: 'mv-edit',
    arrange: async (dir) => {
      git(dir, 'mv', 'c', 'd');
      await writeFile(path.join(dir, 'd'), `${tenLines('c')}wt\n`);
    },
  },
  {
    label: 'a staged move removed from the work tree',
    slug: 'mv-rm',
    arrange: async (dir) => {
      git(dir, 'mv', 'c', 'd');
      await rm(path.join(dir, 'd'));
    },
  },
  {
    label: 'a staged move made executable',
    slug: 'mv-chmod',
    arrange: async (dir) => {
      git(dir, 'mv', 'c', 'd');
      await chmod(path.join(dir, 'd'), 0o755);
      git(dir, 'add', 'd');
    },
  },
  {
    label: 'two staged exact moves under status.renamelimit=1',
    slug: 'limit-exact',
    arrange: async (dir) => {
      git(dir, 'config', 'status.renamelimit', '1');
      git(dir, 'mv', 'c', 'd');
      git(dir, 'mv', 'f', 'h');
    },
  },
  {
    label: 'one source copied to two added files',
    slug: 'one-source',
    arrange: async (dir) => {
      await writeFile(path.join(dir, 'd'), tenLines('c'));
      await writeFile(path.join(dir, 'e'), tenLines('c'));
      git(dir, 'add', 'd', 'e');
      git(dir, 'rm', '-q', 'c');
    },
  },
  {
    label: 'a staged gitlink move',
    slug: 'gitlink-mv',
    arrange: async (dir) => {
      const head = git(dir, 'rev-parse', 'HEAD').trim();
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},sm`);
      await writeFile(
        path.join(dir, '.gitmodules'),
        '[submodule "sm"]\n\tpath = sm\n\turl = ./x\n',
      );
      git(dir, 'add', '.gitmodules');
      runGit(['-C', dir, 'commit', '-q', '-m', 'record'], { env: datedEnv() });
      await mkdir(path.join(dir, 'sm'));
      git(dir, 'mv', 'sm', 'sm2');
    },
  },
  {
    label: 'a deleted file and a gitlink added with its blob id',
    slug: 'file-gitlink',
    arrange: async (dir) => {
      const blob = git(dir, 'rev-parse', 'HEAD:f').trim();
      git(dir, 'rm', '-q', 'f');
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${blob},g2`);
    },
  },
  {
    label: 'a staged move with diff.renames=false',
    slug: 'diff-off',
    arrange: async (dir) => {
      git(dir, 'config', 'diff.renames', 'false');
      git(dir, 'mv', 'c', 'd');
    },
  },
  {
    label: 'a staged move with diff.renames=true and status.renames=false',
    slug: 'status-off',
    arrange: async (dir) => {
      git(dir, 'config', 'diff.renames', 'true');
      git(dir, 'config', 'status.renames', 'false');
      git(dir, 'mv', 'c', 'd');
    },
  },
  {
    label: 'a staged move with diff.renames=false and status.renames=true',
    slug: 'status-on',
    arrange: async (dir) => {
      git(dir, 'config', 'diff.renames', 'false');
      git(dir, 'config', 'status.renames', 'true');
      git(dir, 'mv', 'c', 'd');
    },
  },
  {
    label: 'an unmodified source copied under diff.renames=copies',
    slug: 'copy-unmodified',
    arrange: async (dir) => {
      git(dir, 'config', 'diff.renames', 'copies');
      await writeFile(path.join(dir, 'e'), tenLines('c'));
      git(dir, 'add', 'e');
    },
  },
  {
    label: 'a modified source copied under diff.renames=copies',
    slug: 'copy-diff',
    arrange: copyModifiedSource('diff.renames'),
  },
  {
    label: 'a modified source copied under status.renames=copies',
    slug: 'copy-status',
    arrange: copyModifiedSource('status.renames'),
  },
  {
    label: 'a moved file copied again under diff.renames=copies',
    slug: 'copy-after-move',
    arrange: async (dir) => {
      git(dir, 'config', 'diff.renames', 'copies');
      git(dir, 'mv', 'c', 'd');
      await writeFile(path.join(dir, 'e'), tenLines('c'));
      git(dir, 'add', 'e');
    },
  },
  {
    label: 'two inexact renames under status.renamelimit=1',
    slug: 'limit-inexact',
    arrange: inexactRenamesUnder('status.renamelimit', '1'),
  },
  {
    label: 'two inexact renames under status.renamelimit=2',
    slug: 'limit-two',
    arrange: inexactRenamesUnder('status.renamelimit', '2'),
  },
  {
    label: 'two inexact renames under status.renamelimit=0',
    slug: 'limit-zero',
    arrange: inexactRenamesUnder('status.renamelimit', '0'),
  },
  {
    label: 'two inexact renames under status.renamelimit=-5',
    slug: 'limit-negative',
    arrange: inexactRenamesUnder('status.renamelimit', '-5'),
  },
  {
    label: 'two inexact renames under diff.renamelimit=1',
    slug: 'diff-limit',
    arrange: inexactRenamesUnder('diff.renamelimit', '1'),
  },
  {
    label: 'status.renamelimit=5, =-1, then diff.renamelimit=1',
    slug: 'limit-reopen',
    arrange: inexactRenamesUnderConfig(
      '[status]\n\trenamelimit = 5\n\trenamelimit = -1\n[diff]\n\trenamelimit = 1\n',
    ),
  },
  {
    label: 'diff.renamelimit=1 then status.renamelimit=-1',
    slug: 'limit-reopen-default',
    arrange: inexactRenamesUnderConfig('[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = -1\n'),
  },
  {
    label: 'diff.renamelimit=1, status.renamelimit=-1, then diff.renamelimit=5',
    slug: 'limit-reopen-diff-again',
    arrange: inexactRenamesUnderConfig(
      '[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = 5\n',
    ),
  },
  {
    label: 'status.renamelimit=-1, diff.renamelimit=1, then status.renamelimit=5',
    slug: 'limit-reopen-status-last',
    arrange: inexactRenamesUnderConfig(
      '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = 5\n',
    ),
  },
  {
    label: 'diff.renamelimit=1 then diff.renamelimit=5',
    slug: 'limit-diff-first',
    arrange: inexactRenamesUnderConfig('[diff]\n\trenamelimit = 1\n\trenamelimit = 5\n'),
  },
  {
    label: 'a deleted file and an intent-to-add copy of another',
    slug: 'ita-unstaged-delete',
    arrange: async (dir) => {
      await rm(path.join(dir, 'c'));
      await writeFile(path.join(dir, 'd'), tenLines('f'));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'a staged deletion and an intent-to-add copy of another',
    slug: 'ita-staged-delete',
    arrange: async (dir) => {
      git(dir, 'rm', '-q', 'c');
      await writeFile(path.join(dir, 'd'), tenLines('f'));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'a tracked path unstaged then marked intent-to-add',
    slug: 'ita-over-head',
    arrange: async (dir) => {
      git(dir, 'rm', '-q', '--cached', 'c');
      git(dir, 'add', '-N', 'c');
    },
  },
  {
    label: 'a file moved on disk and the new path marked intent-to-add',
    slug: 'ita-moved',
    arrange: async (dir) => {
      await rename(path.join(dir, 'c'), path.join(dir, 'd'));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'a file moved on disk with its last lines rewritten and marked intent-to-add',
    slug: 'ita-moved-inexact',
    arrange: async (dir) => {
      await rename(path.join(dir, 'c'), path.join(dir, 'd'));
      await writeFile(
        path.join(dir, 'd'),
        `${tenLines('c').split('\n').slice(0, 7).join('\n')}\nX\nY\nZ\n`,
      );
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'two empty files marked intent-to-add under status.renames=copies',
    slug: 'ita-empty-copies',
    arrange: async (dir) => {
      git(dir, 'config', 'status.renames', 'copies');
      await writeFile(path.join(dir, 'p'), '');
      await writeFile(path.join(dir, 'q'), '');
      git(dir, 'add', '-N', 'p', 'q');
    },
  },
  {
    label: 'a file moved on disk and marked intent-to-add under diff.renames=false',
    slug: 'ita-moved-renames-off',
    arrange: async (dir) => {
      git(dir, 'config', 'diff.renames', 'false');
      await rename(path.join(dir, 'c'), path.join(dir, 'd'));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label:
      'status.renames=copies, a tracked file edited and an intent-to-add copy of its index blob',
    slug: 'ita-copy-modified',
    arrange: async (dir) => {
      git(dir, 'config', 'status.renames', 'copies');
      await writeFile(path.join(dir, 'c'), `${tenLines('c')}more\n`);
      await writeFile(path.join(dir, 'd'), tenLines('c', 1));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'status.renames=copies, a tracked file made executable and an intent-to-add copy',
    slug: 'ita-copy-chmod',
    arrange: async (dir) => {
      git(dir, 'config', 'status.renames', 'copies');
      await chmod(path.join(dir, 'c'), 0o755);
      await writeFile(path.join(dir, 'd'), tenLines('c'));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'status.renames=copies, a clean tracked file and an intent-to-add copy',
    slug: 'ita-copy-clean',
    arrange: async (dir) => {
      git(dir, 'config', 'status.renames', 'copies');
      await writeFile(path.join(dir, 'd'), tenLines('c'));
      git(dir, 'add', '-N', 'd');
    },
  },
  {
    label: 'an intent-to-add file removed from the work tree',
    slug: 'ita-removed',
    arrange: async (dir) => {
      await writeFile(path.join(dir, 'd'), tenLines('f'));
      git(dir, 'add', '-N', 'd');
      await rm(path.join(dir, 'd'));
    },
  },
];

describe.skipIf(!GIT_AVAILABLE)('status interop — staged rename pairing', () => {
  describe('Given each staged rename scenario, When status runs', () => {
    it.each(RENAME_MATRIX)(
      'Then $label reconstructs git status --porcelain and --porcelain=v2',
      async ({ slug, arrange }) => {
        // Arrange
        const { dir, ctx } = await baseRepo(slug);
        await arrange(dir);

        // Act
        const result = await statusCmd(ctx);

        // Assert
        expect(reconstruct(result)).toBe(git(dir, 'status', '--porcelain', '--untracked-files=no'));
        expect(reconstructV2(result)).toBe(
          git(dir, 'status', '--porcelain=v2', '--untracked-files=no'),
        );
      },
      SETUP_TIMEOUT,
    );
  });
});

const BULK_COUNT = 1_100;

/** More inexact pairs than the default limit allows, with distinct basenames so no basename shortcut pairs them. */
const bulkRenames = async (dir: string, limit: string): Promise<void> => {
  await mkdir(path.join(dir, 's'));
  await mkdir(path.join(dir, 't'));
  const body = (i: number): string =>
    `${Array.from({ length: 10 }, (_, j) => `f${i}-${j}`).join('\n')}\n`;
  const indexes = Array.from({ length: BULK_COUNT }, (_, i) => i);
  await Promise.all(indexes.map((i) => writeFile(path.join(dir, 's', `f${i}`), body(i))));
  git(dir, 'add', '-A');
  runGit(['-C', dir, 'commit', '-q', '-m', 'bulk'], { env: datedEnv() });
  git(dir, 'rm', '-q', '-r', 's');
  await Promise.all(
    indexes.map((i) => writeFile(path.join(dir, 't', `g${i}`), `${body(i)}extra\n`)),
  );
  git(dir, 'add', '-A');
  git(dir, 'config', 'status.renamelimit', limit);
};

describe.skipIf(!GIT_AVAILABLE)('status interop — rename limit beyond the default', () => {
  describe.each([
    { limit: '0', paired: true },
    { limit: '-5', paired: false },
    { limit: '1100', paired: true },
  ])(
    'Given $limit as status.renamelimit with more pairs than the default allows',
    ({ limit, paired }) => {
      describe('When status runs', () => {
        it(
          'Then tsgit pairs exactly when git does',
          async () => {
            // Arrange
            const { dir, ctx } = await baseRepo(`bulk${limit}`);
            await bulkRenames(dir, limit);

            // Act
            const result = await statusCmd(ctx);

            // Assert
            const renamed = result.changes.filter((c) => c.staged === 'renamed').length;
            expect(renamed).toBe(paired ? BULK_COUNT : 0);
            expect(reconstruct(result)).toBe(
              git(dir, 'status', '--porcelain', '--untracked-files=no'),
            );
          },
          SETUP_TIMEOUT,
        );
      });
    },
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'status interop — a reopened rename limit slot reads diff.renamelimit',
  () => {
    describe.each([
      {
        title: 'status.renamelimit=5, =-1, then diff.renamelimit=abc',
        fragment: '[status]\n\trenamelimit = 5\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc\n',
      },
      {
        title: 'status.renamelimit=-1 then diff.renamelimit=abc',
        fragment: '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc\n',
      },
    ])('Given $title', ({ fragment }) => {
      describe('When status runs', () => {
        it(
          'Then tsgit refuses the bad numeric value as git does',
          async () => {
            // Arrange
            const { dir, ctx } = await baseRepo(`refuse${fragment.length}`);
            await appendFile(path.join(dir, '.git', 'config'), fragment);

            // Act
            const gitResult = tryRunGitWithExit(['-C', dir, 'status', '--porcelain']);
            const error = await statusCmd(ctx).catch((e: unknown) => e);

            // Assert
            expect(gitResult.exitCode).toBe(128);
            expect(gitResult.stderr.split('\n')[0]).toContain(
              "bad numeric config value 'abc' for 'diff.renamelimit'",
            );
            expect(error).toMatchObject({
              data: {
                code: 'CONFIG_BAD_NUMERIC_VALUE',
                key: 'diff.renamelimit',
                value: 'abc',
              },
            });
          },
          SETUP_TIMEOUT,
        );
      });
    });
  },
);

/** git's `-z` record: the rename source after a NUL, every record NUL-terminated. */
const reconstructV2Z = (s: StatusResult): string =>
  [...s.changes]
    .sort(byPath)
    .map((c) => `${v2Line(c).replace('\t', '\0')}\0`)
    .join('');

const LOSSY_PATH = Buffer.from([0x61, 0xff, 0x62]);

/** A committed `a\377b` holding `x\n`, absent from the work tree; `plain` holds the same bytes. */
const lossyRepo = async (slug: string): Promise<{ dir: string; ctx: Context }> => {
  const { dir, ctx } = await baseRepo(slug);
  await writeFile(path.join(dir, 'plain'), 'x\n');
  const blob = git(dir, 'hash-object', '-w', 'plain').trim();
  const line = Buffer.concat([Buffer.from(`100644 ${blob}\t`), LOSSY_PATH, Buffer.from('\n')]);
  runGit(['-C', dir, 'update-index', '--index-info'], { input: line });
  runGit(['-C', dir, 'commit', '-q', '-m', 'lossy'], { env: datedEnv() });
  return { dir, ctx };
};

describe.skipIf(!GIT_AVAILABLE)('status interop — a rename whose source is not UTF-8', () => {
  describe.each([
    {
      title: 'the source removed from the index and plain staged',
      slug: 'lossy-staged',
      arrange: (dir: string) => {
        const zero = Buffer.concat([Buffer.from(`0 ${ZERO_OID}\t`), LOSSY_PATH, Buffer.from('\n')]);
        runGit(['-C', dir, 'update-index', '--index-info'], { input: zero });
        git(dir, 'add', 'plain');
      },
    },
    {
      title: 'the source absent from the work tree and plain intent-to-add',
      slug: 'lossy-worktree',
      arrange: (dir: string) => {
        git(dir, 'add', '-N', 'plain');
      },
    },
  ])('Given a committed a\\377b with $title', ({ slug, arrange }) => {
    describe('When status runs', () => {
      it(
        'Then origin.path carries git -z porcelain v2 lossy view',
        async () => {
          // Arrange
          const { dir, ctx } = await lossyRepo(slug);
          arrange(dir);

          // Act
          const result = await statusCmd(ctx);

          // Assert
          expect(reconstructV2Z(result)).toBe(
            git(dir, 'status', '--porcelain=v2', '-z', '--untracked-files=no'),
          );
        },
        SETUP_TIMEOUT,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)(
  'status interop — an intent-to-add file under a recording clean filter',
  () => {
    /** `c` moved on disk to `d` with its last lines rewritten, `d` marked intent-to-add; a `tee` clean driver logs every clean of `d`. */
    const recordingTwin = async (slug: string, renames: string) => {
      const { dir, ctx } = await baseRepo(slug);
      const log = path.join(dir, '.git', 'clean.log');
      await rm(path.join(dir, 'c'));
      await writeFile(
        path.join(dir, 'd'),
        `${tenLines('c').split('\n').slice(0, 8).join('\n')}\nX\nY\n`,
      );
      await writeFile(path.join(dir, '.git', 'info', 'attributes'), 'd filter=rec\n');
      git(dir, 'config', 'filter.rec.clean', `tee -a "${log}"`);
      git(dir, 'config', 'status.renames', renames);
      git(dir, 'add', '-N', 'd');
      await writeFile(log, '');
      return { dir, ctx, heard: () => readFile(log, 'utf8') };
    };

    describe.each([
      { renames: 'true', cleans: 1 },
      { renames: 'false', cleans: 0 },
    ])('Given status.renames=$renames', ({ renames, cleans }) => {
      describe('When both tools run status', () => {
        it(
          'Then tsgit cleans the intent-to-add file exactly as often as git does',
          async () => {
            // Arrange
            const gitTwin = await recordingTwin(`ita-clean-git-${renames}`, renames);
            const tsgitTwin = await recordingTwin(`ita-clean-tsgit-${renames}`, renames);
            const sut = statusCmd;

            // Act
            const porcelain = git(gitTwin.dir, 'status', '--porcelain', '--untracked-files=no');
            const result = await sut(tsgitTwin.ctx);

            // Assert
            const content = await readFile(path.join(gitTwin.dir, 'd'), 'utf8');
            expect(await gitTwin.heard()).toBe(content.repeat(cleans));
            expect(await tsgitTwin.heard()).toBe(await gitTwin.heard());
            expect(reconstruct(result)).toBe(porcelain);
          },
          SETUP_TIMEOUT,
        );
      });
    });
  },
);
