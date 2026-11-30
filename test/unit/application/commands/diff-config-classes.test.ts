import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { mergeAbort } from '../../../../src/application/commands/abort-merge.js';
import { add } from '../../../../src/application/commands/add.js';
import { blame } from '../../../../src/application/commands/blame.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { catFile } from '../../../../src/application/commands/cat-file.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import {
  cherryPickAbort,
  cherryPickContinue,
  cherryPickRun,
} from '../../../../src/application/commands/cherry-pick.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { mergeContinue } from '../../../../src/application/commands/continue-merge.js';
import { describe as describeCmd } from '../../../../src/application/commands/describe.js';
import { diff } from '../../../../src/application/commands/diff.js';
import { fsck } from '../../../../src/application/commands/fsck.js';
import { grep } from '../../../../src/application/commands/grep.js';
import { init } from '../../../../src/application/commands/init.js';
import { log } from '../../../../src/application/commands/log.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { mv } from '../../../../src/application/commands/mv.js';
import { nameRev } from '../../../../src/application/commands/name-rev.js';
import { notesAdd, notesList, notesRead } from '../../../../src/application/commands/notes.js';
import { rangeDiff } from '../../../../src/application/commands/range-diff.js';
import { readFileAt } from '../../../../src/application/commands/read-file-at.js';
import {
  rebaseAbort,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../../../src/application/commands/rebase.js';
import { reflog } from '../../../../src/application/commands/reflog.js';
import { reset } from '../../../../src/application/commands/reset.js';
import { revList } from '../../../../src/application/commands/rev-list.js';
import { revParse } from '../../../../src/application/commands/rev-parse.js';
import {
  revertAbort,
  revertContinue,
  revertRun,
} from '../../../../src/application/commands/revert.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { shortlog } from '../../../../src/application/commands/shortlog.js';
import { show } from '../../../../src/application/commands/show.js';
import {
  stashApply,
  stashDrop,
  stashList,
  stashPop,
  stashPush,
} from '../../../../src/application/commands/stash.js';
import { status } from '../../../../src/application/commands/status.js';
import { submoduleList } from '../../../../src/application/commands/submodule.js';
import { tagCreate } from '../../../../src/application/commands/tag.js';
import { whatchanged } from '../../../../src/application/commands/whatchanged.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { readCommitData } from '../../../../src/application/primitives/internal/read-commit-data.js';
import { deriveSubmoduleCloneContext } from '../../../../src/application/primitives/internal/submodule-context.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type {
  AuthorIdentity,
  Blob,
  FilePath,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'A',
  email: 'a@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const REN = '[diff]\n\trenames = maybe\n';
const DRV = '[diff "foo"]\n\tbinary = maybe\n';

const seededRepo = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, '1\n2\n3\n');
  await add(ctx, ['a']);
  await commit(ctx, { message: 'one', author: AUTHOR });
  return ctx;
};

const appendConfig = async (ctx: Context, fragment: string): Promise<void> => {
  const path = `${ctx.layout.gitDir}/config`;
  const current = await ctx.fs.readUtf8(path);
  await ctx.fs.writeUtf8(path, current + fragment);
  invalidateConfigCache(ctx);
};

/** Runs `thunk`, capturing its rejection as a `TsgitError` so it can be asserted on. */
const catchTsgitError = async (thunk: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await thunk();
  } catch (err) {
    return err as TsgitError;
  }
  throw new Error('expected thunk to throw');
};

const UI_COMMANDS: ReadonlyArray<
  readonly [string, (ctx: Context, rev?: string) => Promise<unknown>]
> = [
  ['log', (ctx, rev) => log(ctx, rev === undefined ? {} : { rev })],
  ['show', (ctx, rev) => show(ctx, rev)],
  ['whatchanged', (ctx, rev) => whatchanged(ctx, rev === undefined ? {} : { rev })],
  [
    'rangeDiff',
    (ctx) =>
      rangeDiff(ctx, {
        old: { base: 'HEAD', tip: 'HEAD' },
        new: { base: 'HEAD', tip: 'HEAD' },
      }),
  ],
];

describe('Given a malformed diff.renames', () => {
  describe('When a ui-class command runs', () => {
    it.each(UI_COMMANDS)('Then %s refuses with the bad boolean', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames and an unknown revision', () => {
  describe('When log or show resolve the revision', () => {
    it.each(UI_COMMANDS.slice(0, 2))(
      'Then %s refuses on the config, not the revision',
      async (_name, run) => {
        // Arrange
        const ctx = await seededRepo();
        await appendConfig(ctx, REN);

        // Act
        const error = await catchTsgitError(() => run(ctx, 'nosuchrev'));

        // Assert
        expect(error.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'diff.renames' });
      },
    );
  });
});

describe('Given a malformed userdiff driver key', () => {
  describe('When a ui-class command runs', () => {
    it.each(UI_COMMANDS)(
      'Then %s refuses with the bad boolean on the driver',
      async (_name, run) => {
        // Arrange
        const ctx = await seededRepo();
        await appendConfig(ctx, DRV);

        // Act
        const error = await catchTsgitError(() => run(ctx));

        // Assert
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'diff.foo.binary',
          value: 'maybe',
        });
      },
    );
  });
});

const IC = '[core]\n\tignorecase = maybe\n';

const DIFF_READERS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['diff', (ctx) => diff(ctx)],
  ['reflog', (ctx) => reflog(ctx)],
  ['reflog show', (ctx) => reflog(ctx, { action: 'show' })],
  ['notes.read', (ctx) => notesRead(ctx, { object: 'HEAD' })],
];

describe('Given a malformed diff.renames read by diff, reflog and notes', () => {
  describe('When diff, reflog or notes.read runs', () => {
    it.each(DIFF_READERS)('Then %s refuses with the bad boolean', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames and a reflog action outside the list', () => {
  describe('When reflog runs an action that reads no diff config', () => {
    it('Then exists resolves', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const result = await reflog(ctx, { action: 'exists', ref: 'HEAD' });

      // Assert
      expect(result).toEqual({ kind: 'exists', exists: true });
    });
  });
});

describe('Given a malformed diff.renames above a malformed core.ignorecase', () => {
  describe('When notes.read runs', () => {
    it('Then the eager core key wins', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN + IC);

      // Act
      const error = await catchTsgitError(() => notesRead(ctx, { object: 'HEAD' }));

      // Assert
      expect(error.data).toMatchObject({ key: 'core.ignorecase' });
    });
  });

  describe('When reflog lists', () => {
    it('Then the lower line wins', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN + IC);

      // Act
      const error = await catchTsgitError(() => reflog(ctx));

      // Assert
      expect(error.data).toMatchObject({ key: 'diff.renames' });
    });
  });
});

const VALUELESS_ALGORITHM = '[diff "foo"]\n\talgorithm\n';
const BOGUS_ALGORITHM = '[diff]\n\talgorithm = bogus\n';

const USERDIFF_COMMANDS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['grep', (ctx) => grep(ctx, { patterns: [/1/] })],
  ['catFile', (ctx) => catFile(ctx, { ids: [] })],
  ['blame', (ctx) => blame(ctx, 'a')],
];

describe('Given a valueless diff driver algorithm', () => {
  describe('When a userdiff-class or blame command runs', () => {
    it.each(USERDIFF_COMMANDS)('Then %s refuses with the missing value', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, VALUELESS_ALGORITHM);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_MISSING_VALUE',
        key: 'diff.foo.algorithm',
        line: 6,
      });
    });
  });
});

describe('Given an unknown diff.algorithm', () => {
  describe('When blame runs', () => {
    it('Then it refuses with the unknown value', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, BOGUS_ALGORITHM);

      // Act
      const error = await catchTsgitError(() => blame(ctx, 'a'));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_UNKNOWN_VALUE',
        key: 'diff.algorithm',
        value: 'bogus',
      });
    });
  });

  describe('When grep runs', () => {
    it('Then it resolves, userdiff reading no algorithm', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, BOGUS_ALGORITHM);

      // Act
      const outcome = grep(ctx, { patterns: [/1/] });

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

describe('Given a malformed diff.renames read by userdiff-class commands', () => {
  describe('When a userdiff-class or blame command runs', () => {
    it.each(USERDIFF_COMMANDS)('Then %s resolves', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

const STATUS_RENAMES = '[status]\n\trenames = maybe\n';

describe('Given a malformed status.renames and a tagged repository', () => {
  describe('When describe runs with dirty', () => {
    it('Then it resolves, the dirty check reading no diff config', async () => {
      // Arrange
      const ctx = await seededRepo();
      await tagCreate(ctx, { name: 'v1', target: 'HEAD' });
      await appendConfig(ctx, STATUS_RENAMES);

      // Act
      const outcome = describeCmd(ctx, undefined, { dirty: true, tags: true });

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

const STATUS_COMMANDS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['status', (ctx) => status(ctx)],
  ['commit', (ctx) => commit(ctx, { message: 'two', author: AUTHOR, allowEmpty: true })],
];

describe('Given a malformed status.renames', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s refuses on status.renames', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, STATUS_RENAMES);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'status.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames read by the status class', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s refuses on diff.renames', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames followed by status.renames set to true', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s still refuses on diff.renames', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `${REN}[status]\n\trenames = true\n`);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'diff.renames' });
    });
  });
});

describe('Given a malformed diff.renames and status.renames set to false', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s resolves', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `[status]\n\trenames = false\n${REN}`);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

describe('Given a malformed core.ignorecase in a repository without a work tree', () => {
  describe('When status or commit runs', () => {
    it.each([
      ['status', 'status', (ctx: Context) => status(ctx)],
      ['commit', 'commit', (ctx: Context) => commit(ctx, { message: 'two', author: AUTHOR })],
    ] as const)('Then %s refuses on the missing work tree', async (_name, operation, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, IC);
      const { workDir: _workDir, ...layout } = ctx.layout;
      const bare: Context = { ...ctx, layout: { ...layout, bare: true } };

      // Act
      const error = await catchTsgitError(() => run(bare));

      // Assert
      expect(error.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation });
    });
  });
});

describe('Given status.renames set to true before a malformed diff.renames', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s resolves, the diff key left unparsed', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `[status]\n\trenames = true\n${REN}`);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

const withoutWorkTree = (ctx: Context): Context => {
  const { workDir: _workDir, ...layout } = ctx.layout;
  return { ...ctx, layout: { ...layout, bare: true } };
};

const MERGE_COMMANDS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['mergeRun', (ctx) => mergeRun(ctx, { rev: 'side' })],
  ['mergeContinue', (ctx) => mergeContinue(ctx)],
  ['mergeAbort', (ctx) => mergeAbort(ctx)],
];

describe('Given a malformed diff.renames read by merge', () => {
  describe('When a merge command runs', () => {
    it.each(MERGE_COMMANDS)('Then %s refuses on diff.renames', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames followed by diff.renames set to true', () => {
  describe('When mergeRun runs', () => {
    it('Then the malformed first value refuses', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `${REN}[diff]\n\trenames = true\n`);

      // Act
      const error = await catchTsgitError(() => mergeRun(ctx, { rev: 'side' }));

      // Assert
      expect(error.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'diff.renames' });
    });
  });
});

describe('Given a malformed driver key in a repository without a work tree', () => {
  describe('When mergeRun runs', () => {
    it('Then it refuses on the missing work tree', async () => {
      // Arrange
      const ctx = withoutWorkTree(await seededRepo());
      await appendConfig(ctx, DRV);

      // Act
      const error = await catchTsgitError(() => mergeRun(ctx, { rev: 'side' }));

      // Assert
      expect(error.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'merge' });
    });
  });
});

const RENAME_LIMIT = '[diff]\n\trenamelimit = abc\n';
const SEQUENCER_NO_SEQUENCE: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> =
  [
    [
      'cherryPickRun with a missing revision',
      (ctx) => cherryPickRun(ctx, { commits: ['nosuchrev'] }),
    ],
    ['revertRun with a missing revision', (ctx) => revertRun(ctx, { commits: ['nosuchrev'] })],
    ['cherryPickAbort with no sequence', (ctx) => cherryPickAbort(ctx)],
    ['revertAbort with no sequence', (ctx) => revertAbort(ctx)],
  ];

describe('Given a malformed diff.renamelimit read by the sequencer commands', () => {
  describe('When cherry-pick or revert runs ahead of its own refusal', () => {
    it.each(SEQUENCER_NO_SEQUENCE)('Then %s refuses on the config', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
        value: 'abc',
        reason: 'invalid unit',
      });
    });
  });
});

/** `main` sits one commit behind `side`: a rebase of main onto side replays nothing that merges. */
const sideAheadOfMain = async (): Promise<Context> => {
  const ctx = await seededRepo();
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
  await add(ctx, ['b']);
  await commit(ctx, { message: 'two', author: AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return ctx;
};

describe('Given a malformed diff.renamelimit and a rebase that is not up to date', () => {
  describe('When rebaseRun runs', () => {
    it('Then a fast-forward refuses on the config', async () => {
      // Arrange
      const ctx = await sideAheadOfMain();
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() => rebaseRun(ctx, { upstream: 'side' }));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
        value: 'abc',
        reason: 'invalid unit',
      });
    });

    it('Then an interactive run that only drops refuses on the config', async () => {
      // Arrange
      const ctx = await sideAheadOfMain();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c`, 'c\n');
      await add(ctx, ['c']);
      const { id } = await commit(ctx, { message: 'three', author: AUTHOR });
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() =>
        rebaseRun(ctx, { upstream: 'side', interactive: [{ action: 'drop', oid: id }] }),
      );

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
        value: 'abc',
        reason: 'invalid unit',
      });
    });
  });
});

describe('Given a malformed diff.renamelimit and a rebase that is up to date', () => {
  describe('When rebaseRun runs', () => {
    it('Then it resolves up to date', async () => {
      // Arrange
      const ctx = await sideAheadOfMain();
      await checkout(ctx, { rev: 'side' });
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const result = await rebaseRun(ctx, { upstream: 'main' });

      // Assert
      expect(result).toEqual({ kind: 'up-to-date' });
    });
  });
});

describe('Given a malformed diff.renamelimit and no rebase in progress', () => {
  describe('When rebaseContinue runs', () => {
    it('Then it refuses on the config', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
      });
    });
  });
});

describe('Given a malformed diff.renamelimit above a malformed core.ignorecase and no rebase in progress', () => {
  describe('When rebaseContinue runs', () => {
    it('Then the eager class refuses first', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, RENAME_LIMIT + IC);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'core.ignorecase',
      });
    });
  });
});

describe('Given a malformed driver key in a bare repository', () => {
  describe('When cherryPickRun runs', () => {
    it('Then it refuses on the missing work tree', async () => {
      // Arrange
      const ctx = withoutWorkTree(await seededRepo());
      await appendConfig(ctx, DRV);

      // Act
      const error = await catchTsgitError(() => cherryPickRun(ctx, { commits: ['HEAD'] }));

      // Assert
      expect(error.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'cherry-pick' });
    });
  });
});

const IDENTITY = '[user]\n\tname = A\n\temail = a@example.com\n';
const STATUS_REN = '[status]\n\trenames = maybe\n';

const writeAndCommit = async (ctx: Context, content: string, message: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, content);
  await add(ctx, ['a']);
  await commit(ctx, { message, author: AUTHOR });
};

/** `side` and `main` both rewrite `a`, HEAD on `main`: picking `side` stops on a conflict. */
const clashingBranches = async (): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, IDENTITY);
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await writeAndCommit(ctx, 'side\n', 'side edit');
  await checkout(ctx, { rev: 'main' });
  await writeAndCommit(ctx, 'main\n', 'main edit');
  return ctx;
};

const stopOnCherryPick = async (): Promise<Context> => {
  const ctx = await clashingBranches();
  await cherryPickRun(ctx, { commits: ['side'] });
  return ctx;
};

const stopOnRevert = async (): Promise<Context> => {
  const ctx = await clashingBranches();
  await writeAndCommit(ctx, 'later\n', 'later edit');
  await revertRun(ctx, { commits: ['HEAD~1'] });
  return ctx;
};

const stopOnRebase = async (): Promise<Context> => {
  const ctx = await clashingBranches();
  await checkout(ctx, { rev: 'side' });
  await rebaseRun(ctx, { upstream: 'main' });
  return ctx;
};

const resolveConflict = async (ctx: Context): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'resolved\n');
  await add(ctx, ['a']);
};

const CONTINUES: ReadonlyArray<
  readonly [string, () => Promise<Context>, (ctx: Context) => Promise<unknown>]
> = [
  ['cherryPickContinue', stopOnCherryPick, cherryPickContinue],
  ['revertContinue', stopOnRevert, revertContinue],
];

describe('Given a sequencer stopped on a conflict and a malformed status rename key', () => {
  describe('When a continue runs', () => {
    it.each(CONTINUES)(
      'Then %s refuses on diff.renames while the conflict is unresolved',
      async (_name, stop, run) => {
        // Arrange
        const ctx = await stop();
        await appendConfig(ctx, REN);

        // Act
        const error = await catchTsgitError(() => run(ctx));

        // Assert
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'diff.renames',
          value: 'maybe',
        });
      },
    );

    it.each(CONTINUES)(
      'Then %s refuses on status.renames once the conflict is resolved',
      async (_name, stop, run) => {
        // Arrange
        const ctx = await stop();
        await resolveConflict(ctx);
        await appendConfig(ctx, STATUS_REN);

        // Act
        const error = await catchTsgitError(() => run(ctx));

        // Assert
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'status.renames',
          value: 'maybe',
        });
      },
    );

    it('Then rebaseContinue refuses on diff.renames where it commits the resolution', async () => {
      // Arrange
      const ctx = await stopOnRebase();
      await resolveConflict(ctx);
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });

    it('Then rebaseContinue commits nothing and finishes when the resolution was committed by hand', async () => {
      // Arrange
      const ctx = await stopOnRebase();
      await resolveConflict(ctx);
      await commit(ctx, { message: 'by hand', author: AUTHOR });
      await appendConfig(ctx, REN);

      // Act
      const result = await rebaseContinue(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
    });
  });
});

const writeNamed = async (ctx: Context, name: string, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, content);
  await add(ctx, [name]);
};

const commitNamed = async (ctx: Context, name: string, content: string): Promise<string> => {
  await writeNamed(ctx, name, content);
  return (await commit(ctx, { message: `add ${name}`, author: AUTHOR })).id;
};

/** `side` adds `b`; when `main` carries the same bytes, picking `side` changes nothing; when it lacks them, reverting `side` does. */
const sideAddingB = async (main: 'carries-b' | 'lacks-b'): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, IDENTITY);
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await commitNamed(ctx, 'b', 'b\n');
  await checkout(ctx, { rev: 'main' });
  if (main === 'carries-b') await commitNamed(ctx, 'b', 'b\n');
  return ctx;
};

/** `main` commits `b` and `c` together and `side` only `b`, so `side` is not patch-identical yet picks to nothing; HEAD on `side`. */
const sideBecomingEmptyOnMain = async (): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, IDENTITY);
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await commitNamed(ctx, 'b', 'b\n');
  await checkout(ctx, { rev: 'main' });
  await writeNamed(ctx, 'b', 'b\n');
  await writeNamed(ctx, 'c', 'c\n');
  await commit(ctx, { message: 'add b and c', author: AUTHOR });
  await checkout(ctx, { rev: 'side' });
  return ctx;
};

const rebaseOverEmptySide = async (ctx: Context): Promise<unknown> =>
  rebaseRun(ctx, {
    upstream: 'main',
    interactive: [{ action: 'pick', oid: await resolveRef(ctx, 'refs/heads/side' as RefName) }],
  });

/** `side` adds `b` then removes it again, so folding the second into the first leaves the first's parent tree. */
const sideUndoingItself = async (): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, IDENTITY);
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await commitNamed(ctx, 'b', 'b\n');
  await rm(ctx, ['b']);
  await commit(ctx, { message: 'drop b', author: AUTHOR });
  return ctx;
};

const rebaseFixupUndoingItself = async (ctx: Context): Promise<unknown> => {
  const dropped = await resolveRef(ctx, 'refs/heads/side' as RefName);
  const added = (await readCommitData(ctx, dropped)).parents[0] as ObjectId;
  return rebaseRun(ctx, {
    upstream: 'main',
    interactive: [
      { action: 'pick', oid: added },
      { action: 'fixup', oid: dropped },
    ],
  });
};

const IGNORE_SUBMODULES_BOGUS = '[diff]\n\tignoreSubmodules = bogus\n';

const EMPTY_STOPS: ReadonlyArray<
  readonly [string, () => Promise<Context>, (ctx: Context) => Promise<unknown>, string | undefined]
> = [
  [
    'cherryPickRun of a redundant commit',
    () => sideAddingB('carries-b'),
    (ctx) => cherryPickRun(ctx, { commits: ['side'] }),
    'CHERRY_PICK_HEAD',
  ],
  [
    'cherryPickRun of a sequence led by a redundant commit',
    () => sideAddingB('carries-b'),
    (ctx) => cherryPickRun(ctx, { commits: ['side', 'main~1'] }),
    'sequencer/todo',
  ],
  [
    'revertRun of an absent change',
    () => sideAddingB('lacks-b'),
    (ctx) => revertRun(ctx, { commits: ['side'] }),
    undefined,
  ],
  [
    'revertRun of a sequence led by an absent change',
    () => sideAddingB('lacks-b'),
    (ctx) => revertRun(ctx, { commits: ['side', 'main'] }),
    'sequencer/todo',
  ],
  [
    'rebaseRun -i over a pick that became empty',
    sideBecomingEmptyOnMain,
    rebaseOverEmptySide,
    'CHERRY_PICK_HEAD',
  ],
  [
    'rebaseRun -i over a fixup that empties its group',
    sideUndoingItself,
    rebaseFixupUndoingItself,
    'rebase-merge/amend',
  ],
];

/** A lone empty revert leaves no state to check, so only the stops that persist one are listed. */
const STATEFUL_EMPTY_STOPS = EMPTY_STOPS.flatMap(([name, setup, sut, stateFile]) =>
  stateFile === undefined ? [] : [[name, setup, sut, stateFile] as const],
);

describe('Given a pick or revert that stops empty and a malformed status-class key', () => {
  describe('When the sequencer reaches the empty stop', () => {
    it.each(EMPTY_STOPS)('Then %s refuses on status.renames', async (_name, setup, sut) => {
      // Arrange
      const ctx = await setup();
      await appendConfig(ctx, STATUS_REN);

      // Act
      const error = await catchTsgitError(() => sut(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'status.renames',
        value: 'maybe',
      });
    });

    it.each(EMPTY_STOPS)('Then %s refuses on diff.ignoreSubmodules', async (_name, setup, sut) => {
      // Arrange
      const ctx = await setup();
      await appendConfig(ctx, IGNORE_SUBMODULES_BOGUS);

      // Act
      const error = await catchTsgitError(() => sut(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_INVALID_ENUM_VALUE',
        key: 'diff.ignoresubmodules',
        value: 'bogus',
      });
    });

    it('Then rebaseRun -i over a pick that became empty refuses on status.renamelimit', async () => {
      // Arrange
      const ctx = await sideBecomingEmptyOnMain();
      await appendConfig(ctx, '[status]\n\trenamelimit = abc\n');

      // Act
      const error = await catchTsgitError(() => rebaseOverEmptySide(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'status.renamelimit',
        value: 'abc',
      });
    });

    it.each(STATEFUL_EMPTY_STOPS)(
      'Then %s leaves the empty stop state behind',
      async (_name, setup, sut, stateFile) => {
        // Arrange
        const ctx = await setup();
        await appendConfig(ctx, STATUS_REN);

        // Act
        await catchTsgitError(() => sut(ctx));

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${stateFile}`)).toBe(true);
      },
    );
  });
});

/** `main` moves on after its clashing edit, so reverting that edit conflicts with the later one. */
const clashingThenLater = async (): Promise<Context> => {
  const ctx = await clashingBranches();
  await writeAndCommit(ctx, 'later\n', 'later edit');
  return ctx;
};

const CONFLICT_STOPS: ReadonlyArray<
  readonly [string, () => Promise<Context>, (ctx: Context) => Promise<{ readonly kind: string }>]
> = [
  [
    'cherryPickRun of a clashing commit',
    clashingBranches,
    (ctx) => cherryPickRun(ctx, { commits: ['side'] }),
  ],
  [
    'revertRun of a clashing commit',
    clashingThenLater,
    (ctx) => revertRun(ctx, { commits: ['HEAD~1'] }),
  ],
];

const STATUS_CLASS_KEYS = [
  ['status.renames', STATUS_REN],
  ['diff.ignoreSubmodules', IGNORE_SUBMODULES_BOGUS],
] as const;

const CONFLICT_CASES = CONFLICT_STOPS.flatMap(([name, setup, sut]) =>
  STATUS_CLASS_KEYS.map(([key, fragment]) => [name, key, setup, sut, fragment] as const),
);

describe('Given a pick or revert that stops on a conflict and a malformed status-class key', () => {
  describe('When the sequencer reaches the conflict stop', () => {
    it.each(CONFLICT_CASES)(
      'Then %s stops on the conflict over a malformed %s',
      async (_name, _key, setup, sut, fragment) => {
        // Arrange
        const ctx = await setup();
        await appendConfig(ctx, fragment);

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toMatchObject({
          kind: 'conflict',
          conflicts: [{ path: 'a', type: 'content' }],
        });
      },
    );
  });
});

/** `topic` carries `x` then `second`; `main` has moved on in file `a`: a `clashing` second commit conflicts with it. */
const editStop = async (second: 'clean' | 'clashing', plan: StopPlan): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, IDENTITY);
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const first = await commitNamed(ctx, 'x', 'x\n');
  const next =
    second === 'clean'
      ? await commitNamed(ctx, 'e', 'e\n')
      : await commitNamed(ctx, 'a', 'clash\n');
  await checkout(ctx, { rev: 'main' });
  await writeAndCommit(ctx, 'main\n', 'main edit');
  await checkout(ctx, { rev: 'topic' });
  const oids = [first, next];
  const interactive = plan.map((action, index) => ({ action, oid: oids[index] as string }));
  await rebaseRun(ctx, { upstream: 'main', interactive });
  return ctx;
};

type StopPlan = ReadonlyArray<'edit' | 'pick' | 'fixup'>;

describe('Given an interactive rebase stopped and a malformed status rename key', () => {
  describe('When rebaseContinue reaches the step that commits', () => {
    it('Then a resolved conflicted pick refuses on diff.renames', async () => {
      // Arrange
      const ctx = await editStop('clashing', ['pick', 'pick']);
      await resolveConflict(ctx);
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });

    it('Then a resolved conflicted pick refuses on status.renames', async () => {
      // Arrange
      const ctx = await editStop('clashing', ['pick', 'pick']);
      await resolveConflict(ctx);
      await appendConfig(ctx, STATUS_REN);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'status.renames',
        value: 'maybe',
      });
    });

    it('Then an edit stop left as is refuses when a pick is left', async () => {
      // Arrange
      const ctx = await editStop('clean', ['edit', 'pick']);
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });

    it('Then skipping an edit stop refuses when a pick is left', async () => {
      // Arrange
      const ctx = await editStop('clean', ['edit', 'pick']);
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => rebaseSkip(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });

    it('Then an edit stop left as is finishes when no pick is left', async () => {
      // Arrange
      const ctx = await editStop('clean', ['edit']);
      await appendConfig(ctx, REN);

      // Act
      const result = await rebaseContinue(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
    });

    it('Then an edit stop amended with staged changes refuses', async () => {
      // Arrange
      const ctx = await editStop('clean', ['edit']);
      await writeNamed(ctx, 'y', 'y\n');
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });

    it('Then a resolved conflicted fixup refuses', async () => {
      // Arrange
      const ctx = await editStop('clashing', ['pick', 'fixup']);
      await resolveConflict(ctx);
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => rebaseContinue(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

const dirtyRepo = async (): Promise<Context> => {
  const ctx = await seededRepo();
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, '1\n2\n3\n4\n');
  return ctx;
};

const stashedRepo = async (): Promise<Context> => {
  const ctx = await dirtyRepo();
  await stashPush(ctx);
  return ctx;
};

const STASH_BASIC_COMMANDS: ReadonlyArray<
  readonly [string, () => Promise<Context>, (ctx: Context) => Promise<unknown>]
> = [
  ['stashPush', dirtyRepo, (ctx) => stashPush(ctx)],
  ['stashList', seededRepo, (ctx) => stashList(ctx)],
  ['stashApply', stashedRepo, (ctx) => stashApply(ctx)],
  ['stashPop', stashedRepo, (ctx) => stashPop(ctx)],
  ['stashDrop', stashedRepo, (ctx) => stashDrop(ctx)],
];

describe('Given a malformed diff.renamelimit read by stash', () => {
  describe('When a stash command runs', () => {
    it.each(STASH_BASIC_COMMANDS)('Then %s refuses on the bad numeric', async (_n, build, run) => {
      // Arrange
      const ctx = await build();
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
        value: 'abc',
        reason: 'invalid unit',
      });
    });
  });
});

describe('Given a malformed diff.renames and one stash', () => {
  describe('When stashList runs', () => {
    it('Then it refuses on diff.renames', async () => {
      // Arrange
      const ctx = await stashedRepo();
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => stashList(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames and no stash', () => {
  describe('When stashList runs', () => {
    it('Then it lists nothing', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const result = await stashList(ctx);

      // Assert
      expect(result.entries).toEqual([]);
    });
  });
});

describe('Given a malformed core.ignorecase in a repository without a work tree, read by stash', () => {
  describe('When stashList runs', () => {
    it('Then it refuses on the missing work tree', async () => {
      // Arrange
      const ctx = withoutWorkTree(await seededRepo());
      await appendConfig(ctx, IC);

      // Act
      const error = await catchTsgitError(() => stashList(ctx));

      // Assert
      expect(error.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'stash list' });
    });
  });
});

const GITLINK_ID = '1111111111111111111111111111111111111111' as ObjectId;
const GITMODULES = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';

const blobOf = (text: string): Blob => ({
  type: 'blob',
  content: new TextEncoder().encode(text),
  id: '' as ObjectId,
});

/** How `foo` stands: registered or not in the config, and what its `.git` is. */
type SubmoduleShape = 'active' | 'unpopulated' | 'inactive' | 'deactivated' | 'not-a-repository';

const REGISTERED = '[submodule "foo"]\n\turl = https://e/foo.git\n';

const SHAPES: Readonly<
  Record<SubmoduleShape, { readonly config: string; readonly dotGit?: 'gitfile' | 'directory' }>
> = {
  active: { config: REGISTERED, dotGit: 'gitfile' },
  unpopulated: { config: REGISTERED },
  inactive: { config: '', dotGit: 'gitfile' },
  deactivated: { config: `${REGISTERED}\tactive = false\n`, dotGit: 'gitfile' },
  'not-a-repository': { config: REGISTERED, dotGit: 'directory' },
};

const submoduleRepo = async (shape: SubmoduleShape): Promise<Context> => {
  const ctx = await seededRepo();
  const blobId = await writeObject(ctx, blobOf(GITMODULES));
  const tree = await writeTree(ctx, [
    treeEntry(FILE_MODE.REGULAR, '.gitmodules', blobId),
    treeEntry(FILE_MODE.GITLINK, 'foo', GITLINK_ID),
  ]);
  const commitId = await writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree,
      parents: [],
      author: AUTHOR,
      committer: AUTHOR,
      message: 'sub',
      extraHeaders: [],
    },
  });
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${commitId}\n`);
  const { config, dotGit } = SHAPES[shape];
  await appendConfig(ctx, config);
  const checkout = `${ctx.layout.workDir}/foo/.git`;
  if (dotGit === 'gitfile') await ctx.fs.writeUtf8(checkout, 'gitdir: ../.git\n');
  if (dotGit === 'directory') await ctx.fs.mkdir(checkout);
  return ctx;
};

describe('Given a malformed diff.renamelimit and one active populated submodule', () => {
  describe('When submoduleList runs', () => {
    it('Then it refuses on the bad numeric', async () => {
      // Arrange
      const ctx = await submoduleRepo('active');
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
        value: 'abc',
        reason: 'invalid unit',
      });
    });
  });
});

const UNREAD_SHAPES: ReadonlyArray<readonly [string, SubmoduleShape]> = [
  ['a registered unpopulated submodule', 'unpopulated'],
  ['a populated submodule with no url', 'inactive'],
  ['a populated submodule whose url is set and active is false', 'deactivated'],
  ['an active submodule whose .git directory is no repository', 'not-a-repository'],
];

describe.each(UNREAD_SHAPES)('Given a malformed diff.renamelimit and %s', (_title, shape) => {
  describe('When submoduleList runs', () => {
    it('Then it lists the submodule', async () => {
      // Arrange
      const ctx = await submoduleRepo(shape);
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const result = await submoduleList(ctx);

      // Assert
      expect(result.entries.map((entry) => entry.name)).toEqual(['foo']);
    });
  });
});

describe('Given a malformed diff.renamelimit and no submodule', () => {
  describe('When submoduleList runs', () => {
    it('Then it lists nothing', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const result = await submoduleList(ctx);

      // Assert
      expect(result.entries).toEqual([]);
    });
  });
});

const OUTSIDE_PATTERN = '[submodule]\n\tactive = ../x\n';
const OUTSIDE_REFUSAL = { code: 'PATHSPEC_OUTSIDE_REPO', path: '../x' } as const;

const OUTSIDE_PATTERN_ROWS: ReadonlyArray<readonly [string, SubmoduleShape, string]> = [
  ['one active populated submodule', 'active', ''],
  ['one active populated submodule and a malformed diff.renamelimit', 'active', RENAME_LIMIT],
  ['a registered unpopulated submodule', 'unpopulated', ''],
];

describe.each(OUTSIDE_PATTERN_ROWS)(
  'Given a submodule.active pathspec climbing above the work tree and %s',
  (_title, shape, fragment) => {
    describe('When submoduleList runs', () => {
      it('Then it refuses the pathspec', async () => {
        // Arrange
        const ctx = await submoduleRepo(shape);
        await appendConfig(ctx, OUTSIDE_PATTERN + fragment);

        // Act
        const error = await catchTsgitError(() => submoduleList(ctx));

        // Assert
        expect(error.data).toEqual(OUTSIDE_REFUSAL);
      });
    });
  },
);

describe('Given a submodule.active pathspec climbing above the work tree and active set on the submodule', () => {
  describe('When submoduleList runs over a malformed diff.renamelimit', () => {
    it('Then it refuses on the bad numeric', async () => {
      // Arrange
      const ctx = await submoduleRepo('active');
      await appendConfig(
        ctx,
        `${OUTSIDE_PATTERN}[submodule "foo"]\n\tactive = true\n${RENAME_LIMIT}`,
      );

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
      });
    });
  });
});

const commitTree = (ctx: Context, tree: ObjectId): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: { tree, parents: [], author: AUTHOR, committer: AUTHOR, message: 'm', extraHeaders: [] },
  });

const gitmodulesOf = (names: ReadonlyArray<string>): string =>
  names
    .map((name) => `[submodule "${name}"]\n\tpath = ${name}\n\turl = https://e/${name}.git\n`)
    .join('');

/** A commit whose tree carries `.gitmodules` and one gitlink per `links` entry. */
const commitGitlinks = async (
  ctx: Context,
  links: ReadonlyArray<readonly [string, ObjectId]>,
): Promise<ObjectId> => {
  const gitmodules = await writeObject(ctx, blobOf(gitmodulesOf(links.map(([name]) => name))));
  const tree = await writeTree(ctx, [
    treeEntry(FILE_MODE.REGULAR, '.gitmodules', gitmodules),
    ...links.map(([name, id]) => treeEntry(FILE_MODE.GITLINK, name, id)),
  ]);
  return commitTree(ctx, tree);
};

/** An absorbed `.git/modules/<name>` repository whose HEAD is what `build` returns, populated at `<name>/.git`. */
const absorbedSubmodule = async (
  ctx: Context,
  name: string,
  build: (child: Context) => Promise<ObjectId>,
): Promise<ObjectId> => {
  const child = deriveSubmoduleCloneContext(ctx, name, name as FilePath);
  await ctx.fs.writeUtf8(`${child.layout.gitDir}/config`, '[core]\n\tbare = false\n');
  await ctx.fs.mkdir(`${child.layout.gitDir}/refs`);
  const head = await build(child);
  await ctx.fs.writeUtf8(`${child.layout.gitDir}/HEAD`, `${head}\n`);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}/.git`, `gitdir: ../.git/modules/${name}\n`);
  return head;
};

const pointHeadAt = async (ctx: Context, links: ReadonlyArray<readonly [string, ObjectId]>) => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${await commitGitlinks(ctx, links)}\n`);
};

/** `first` and `second` are active and populated; `second`'s gitlink names a blob in its own store, so recursing into it fails the walk. */
const populatedThenUnreadable = async (): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, gitmodulesOf(['first', 'second']));
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/first/.git`, 'gitdir: ../.git\n');
  const blob = await absorbedSubmodule(ctx, 'second', (child) =>
    writeObject(child, blobOf('not a commit')),
  );
  await pointHeadAt(ctx, [
    ['first', GITLINK_ID],
    ['second', blob],
  ]);
  return ctx;
};

describe('Given a populated submodule ahead of one the walk cannot recurse into', () => {
  describe('When submoduleList recurses', () => {
    it('Then the walk failure surfaces when the config is valid', async () => {
      // Arrange
      const ctx = await populatedThenUnreadable();

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx, { recursive: true }));

      // Assert
      expect(error.data).toMatchObject({
        code: 'UNEXPECTED_OBJECT_TYPE',
        expected: 'tree',
        actual: 'blob',
      });
    });

    it('Then a malformed diff.renamelimit is refused at the first populated submodule', async () => {
      // Arrange
      const ctx = await populatedThenUnreadable();
      await appendConfig(ctx, RENAME_LIMIT);

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx, { recursive: true }));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
      });
    });
  });
});

const VALUELESS_TEXTCONV = '[diff "x"]\n\ttextconv\n';

/** `sub` is active, populated, and its own config carries a valueless driver key; `sub/inner`, active in it, is populated on demand. */
const nestedSubmodule = async (
  inner: 'populated' | 'unpopulated',
  activation = gitmodulesOf(['inner']),
): Promise<Context> => {
  const ctx = await seededRepo();
  await appendConfig(ctx, gitmodulesOf(['sub']));
  const subHead = await absorbedSubmodule(ctx, 'sub', async (child) => {
    const config = `${child.layout.gitDir}/config`;
    const own = activation + VALUELESS_TEXTCONV;
    await ctx.fs.writeUtf8(config, (await ctx.fs.readUtf8(config)) + own);
    return commitGitlinks(child, [['inner', GITLINK_ID]]);
  });
  if (inner === 'populated')
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/inner/.git`, 'gitdir: ../../.git\n');
  await pointHeadAt(ctx, [['sub', subHead]]);
  return ctx;
};

describe('Given a populated submodule whose own config is malformed', () => {
  describe('When submoduleList recurses into a populated nested submodule', () => {
    it('Then it refuses on the submodule config', async () => {
      // Arrange
      const ctx = await nestedSubmodule('populated');

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx, { recursive: true }));

      // Assert
      expect(error.data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'diff.x.textconv' });
    });
  });

  describe('When submoduleList recurses into a nested submodule its own submodule.active names', () => {
    it('Then it matches the pathspec against the path inside the submodule', async () => {
      // Arrange
      const ctx = await nestedSubmodule('populated', '[submodule]\n\tactive = inner\n');

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx, { recursive: true }));

      // Assert
      expect(error.data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'diff.x.textconv' });
    });
  });

  describe('When submoduleList recurses into an unpopulated nested submodule', () => {
    it('Then it lists both levels', async () => {
      // Arrange
      const ctx = await nestedSubmodule('unpopulated');

      // Act
      const result = await submoduleList(ctx, { recursive: true });

      // Assert
      expect(result.entries.map((entry) => entry.path)).toEqual(['sub', 'sub/inner']);
    });
  });

  describe('When submoduleList does not recurse', () => {
    it('Then it lists the submodule', async () => {
      // Arrange
      const ctx = await nestedSubmodule('populated');

      // Act
      const result = await submoduleList(ctx);

      // Assert
      expect(result.entries.map((entry) => entry.path)).toEqual(['sub']);
    });
  });
});

describe('Given an active populated submodule ahead of one only a submodule.active pathspec climbing above the work tree judges', () => {
  describe('When submoduleList runs', () => {
    it('Then it refuses the pathspec at the second submodule', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(
        ctx,
        `${gitmodulesOf(['first', 'second'])}[submodule "first"]\n\tactive = true\n${OUTSIDE_PATTERN}`,
      );
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/first/.git`, 'gitdir: ../.git\n');
      await pointHeadAt(ctx, [
        ['first', GITLINK_ID],
        ['second', GITLINK_ID],
      ]);

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx));

      // Assert
      expect(error.data).toEqual(OUTSIDE_REFUSAL);
    });
  });
});

describe('Given a populated submodule whose own submodule.active climbs above its work tree', () => {
  describe('When submoduleList recurses into its populated nested submodule', () => {
    it('Then it refuses the pathspec before the submodule config', async () => {
      // Arrange
      const ctx = await nestedSubmodule('populated', OUTSIDE_PATTERN);

      // Act
      const error = await catchTsgitError(() => submoduleList(ctx, { recursive: true }));

      // Assert
      expect(error.data).toEqual(OUTSIDE_REFUSAL);
    });
  });
});

const NESTED_UNDER_INACTIVE: ReadonlyArray<readonly [string, string]> = [
  ['a malformed own config', gitmodulesOf(['inner'])],
  ['a malformed own config and a submodule.active climbing above it', OUTSIDE_PATTERN],
];

const deactivate = (ctx: Context): Promise<void> =>
  appendConfig(ctx, '[submodule "sub"]\n\tactive = false\n');

/** git's `deinit` empties the checkout but keeps the absorbed repository. */
const depopulate = (ctx: Context): Promise<void> => ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);

const UNREACHED_PARENTS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<void>]> = [
  ['deactivated', deactivate],
  ['unpopulated', depopulate],
];

describe.each(UNREACHED_PARENTS)('Given a %s submodule', (_shape, leaveUnreached) => {
  describe.each(NESTED_UNDER_INACTIVE)(
    'When it has %s and submoduleList recurses',
    (_title, activation) => {
      it('Then it lists the submodule alone without reading its config', async () => {
        // Arrange
        const ctx = await nestedSubmodule('populated', activation);
        await leaveUnreached(ctx);

        // Act
        const result = await submoduleList(ctx, { recursive: true });

        // Assert
        expect(result.entries.map((entry) => entry.path)).toEqual(['sub']);
      });
    },
  );
});

describe('Given a deactivated submodule ahead of an active populated one', () => {
  describe('When submoduleList recurses', () => {
    it('Then it lists the deactivated one alone and still walks into the next', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(
        ctx,
        gitmodulesOf(['off', 'on']) + '[submodule "off"]\n\tactive = false\n',
      );
      const off = await absorbedSubmodule(ctx, 'off', (child) =>
        commitGitlinks(child, [['deep', GITLINK_ID]]),
      );
      const on = await absorbedSubmodule(ctx, 'on', (child) =>
        commitGitlinks(child, [['deep', GITLINK_ID]]),
      );
      await pointHeadAt(ctx, [
        ['off', off],
        ['on', on],
      ]);

      // Act
      const result = await submoduleList(ctx, { recursive: true });

      // Assert
      expect(result.entries.map((entry) => entry.path)).toEqual(['off', 'on', 'on/deep']);
    });
  });
});

const VALUELESS_WORDREGEX = '[diff "foo"]\n\twordregex\n';

type NoneCommand = readonly [string, (ctx: Context) => Promise<unknown>, () => Promise<Context>];

const none = (
  name: string,
  run: (ctx: Context) => Promise<unknown>,
  prepare: () => Promise<Context> = seededRepo,
): NoneCommand => [name, run, prepare];

const NONE_COMMANDS: ReadonlyArray<NoneCommand> = [
  none('add', (ctx) => add(ctx, ['a'])),
  none('reset', (ctx) => reset(ctx, { mode: 'mixed', rev: 'HEAD' })),
  none('checkout', (ctx) => checkout(ctx, { rev: 'HEAD', detach: true })),
  none('branchCreate', (ctx) => branchCreate(ctx, { name: 'topic' })),
  none('tagCreate', (ctx) => tagCreate(ctx, { name: 'v1', target: 'HEAD' })),
  none('revParse', (ctx) => revParse(ctx, 'HEAD')),
  none('describe with dirty', async (ctx) => {
    await tagCreate(ctx, { name: 'v0', target: 'HEAD' });
    return describeCmd(ctx, undefined, { dirty: true, tags: true });
  }),
  none('fsck', (ctx) => fsck(ctx)),
  none('notesAdd', (ctx) =>
    notesAdd(ctx, { object: 'HEAD', content: new TextEncoder().encode('n\n') }),
  ),
  none('notesList', (ctx) => notesList(ctx)),
  none('readFileAt', (ctx) => readFileAt(ctx, 'HEAD', 'a')),
  none('mv', (ctx) => mv(ctx, ['a'], 'z')),
  none('rm', (ctx) => rm(ctx, ['a'])),
  none('revList', (ctx) => revList(ctx)),
  none('nameRev', (ctx) => nameRev(ctx, 'HEAD')),
  none('shortlog', (ctx) => shortlog(ctx)),
  none('reflog exists', (ctx) => reflog(ctx, { action: 'exists', ref: 'HEAD' })),
  none('submoduleList without a gitlink', (ctx) => submoduleList(ctx)),
  none('rebaseAbort mid-rebase', (ctx) => rebaseAbort(ctx), stopOnRebase),
];

const DRIVER_FRAGMENTS = [
  ['diff.foo.binary', DRV],
  ['a valueless diff.foo.wordregex', VALUELESS_WORDREGEX],
] as const;

describe.each(DRIVER_FRAGMENTS)('Given %s malformed', (_label, fragment) => {
  describe('When a command that loads no diff config runs', () => {
    it.each(NONE_COMMANDS)('Then %s resolves', async (_name, run, prepare) => {
      // Arrange
      const ctx = await prepare();
      await appendConfig(ctx, `${fragment}${IDENTITY}`);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.not.toThrow();
    });
  });
});
