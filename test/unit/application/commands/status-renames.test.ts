import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { readStatusRenameConfig } from '../../../../src/application/commands/internal/status-rename-config.js';
import {
  NO_PAIRING,
  pairStagedRenames,
} from '../../../../src/application/commands/internal/status-rename-pairing.js';
import { mv } from '../../../../src/application/commands/mv.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { status, statusForDirtyCheck } from '../../../../src/application/commands/status.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { DiffChange, TreeDiff } from '../../../../src/domain/diff/diff-change.js';
import type {
  AuthorIdentity,
  Blob,
  FileMode,
  FilePath,
  ObjectId,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';

const AUTHOR: AuthorIdentity = {
  name: 'A',
  email: 'a@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const REGULAR = '100644';
const SYMLINK = '120000';
const TEN_LINES = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n';

const seededRepo = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c`, TEN_LINES);
  await add(ctx, ['c']);
  await commit(ctx, { message: 'one', author: AUTHOR });
  return ctx;
};

const appendConfig = async (ctx: Context, fragment: string): Promise<void> => {
  const path = `${ctx.layout.gitDir}/config`;
  await ctx.fs.writeUtf8(path, `${await ctx.fs.readUtf8(path)}${fragment}`);
  invalidateConfigCache(ctx);
};

const kindsOf = (changes: ReadonlyArray<{ path: string; staged?: string }>) =>
  changes.map(({ path, staged }) => [path, staged]);

const SEQ_ONE_TO_TEN = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n';
const FILE_F = 'f1\nf2\nf3\nf4\nf5\nf6\nf7\nf8\nf9\nf10\n';

/** `c` -> `d` and `f` -> `h`, each with one trailing line added: similar, not identical. */
const inexactRenames = async (ctx: Context): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, FILE_F);
  await add(ctx, ['f']);
  await commit(ctx, { message: 'two', author: AUTHOR });
  await mv(ctx, ['c'], 'd');
  await mv(ctx, ['f'], 'h');
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, `${TEN_LINES}x\n`);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/h`, `${FILE_F}y\n`);
  await add(ctx, ['d', 'h']);
};

const blobId = (ctx: Context, content: string): Promise<ObjectId> => {
  const blob: Blob = {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  };
  return writeObject(ctx, blob);
};

/** `git add -N`: the entry names the empty blob, carries no stat size and holds the placeholder flag. */
const markIntentToAdd = async (ctx: Context, path: string): Promise<void> => {
  const empty = await blobId(ctx, '');
  const index = await readIndex(ctx);
  const entries = index.entries.map((entry) =>
    entry.path === path
      ? { ...entry, id: empty, fileSize: 0, flags: { ...entry.flags, intentToAdd: true } }
      : entry,
  );
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries }, ctx),
  );
};

const writeWork = (ctx: Context, path: string, content: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

const intentToAddFile = async (ctx: Context, path: string, content: string): Promise<void> => {
  await writeWork(ctx, path, content);
  await add(ctx, [path]);
  await markIntentToAdd(ctx, path);
};

/** `git add -N` of a file whose blob git never stored: the loose object `add` wrote is removed. */
const intentToAddUnstored = async (ctx: Context, path: string, content: string): Promise<void> => {
  await writeWork(ctx, path, content);
  await add(ctx, [path]);
  const stored = (await readIndex(ctx)).entries.find((entry) => entry.path === path)?.id as string;
  await markIntentToAdd(ctx, path);
  await ctx.fs.rm(`${ctx.layout.gitDir}/objects/${stored.slice(0, 2)}/${stored.slice(2)}`);
};

const addOf = (path: string, id: ObjectId): DiffChange => ({
  type: 'add',
  newPath: path as FilePath,
  newId: id,
  newMode: REGULAR as FileMode,
});

const deleteOf = (path: string, id: ObjectId): DiffChange => ({
  type: 'delete',
  oldPath: path as FilePath,
  oldId: id,
  oldMode: REGULAR as FileMode,
});

describe('status staged renames', () => {
  describe('Given a tracked file moved with mv', () => {
    describe('When status runs', () => {
      it('Then one renamed record carries the origin and the source blob', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        const blob = await blobId(ctx, TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            origin: { path: 'c', score: 100 },
            head: { id: blob, mode: REGULAR },
            index: { id: blob, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a file moved and rewritten to a partial match', () => {
    describe('When status runs', () => {
      it('Then the score is the detector percentage rounded down', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        const content = `${TEN_LINES.split('\n').slice(0, 7).join('\n')}\nn8\nn9\nn10\n`;
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, content);
        await add(ctx, ['d']);
        const index = await blobId(ctx, content);
        const head = await blobId(ctx, TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            origin: { path: 'c', score: 67 },
            head: { id: head, mode: REGULAR },
            index: { id: index, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a file replaced by an unrelated one', () => {
    describe('When status runs', () => {
      it('Then it reports a deletion and an addition', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await rm(ctx, ['c']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, 'x\ny\nz\n');
        await add(ctx, ['d']);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes.map(({ path, staged }) => [path, staged])).toEqual([
          ['c', 'deleted'],
          ['d', 'added'],
        ]);
      });
    });
  });

  describe('Given a renamed file edited in the work tree', () => {
    describe('When status runs', () => {
      it('Then the record is renamed and unstaged modified', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, `${TEN_LINES}more\n`);
        const blob = await blobId(ctx, TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            unstaged: 'modified',
            origin: { path: 'c', score: 100 },
            head: { id: blob, mode: REGULAR },
            index: { id: blob, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a renamed file removed from the work tree', () => {
    describe('When status runs', () => {
      it('Then the record is renamed and unstaged deleted with no worktree side', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await ctx.fs.rm(`${ctx.layout.workDir}/d`);
        const blob = await blobId(ctx, TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            unstaged: 'deleted',
            origin: { path: 'c', score: 100 },
            head: { id: blob, mode: REGULAR },
            index: { id: blob, mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a deleted file and one added file of the same content', () => {
    describe('When the rename limit is forced to one', () => {
      it('Then the exact pairs still pair', async () => {
        // Arrange
        const sut = pairStagedRenames;
        const ctx = await seededRepo();
        const staged: TreeDiff = {
          changes: [
            deleteOf('c', await blobId(ctx, TEN_LINES)),
            addOf('d', await blobId(ctx, TEN_LINES)),
            deleteOf('e', await blobId(ctx, 'second\nfile\n')),
            addOf('f', await blobId(ctx, 'second\nfile\n')),
          ],
        };
        // Act
        const result = await sut(ctx, staged, { mode: 'renames', limit: 1 });
        // Assert
        expect(result.changes.map((change) => change.type)).toEqual(['rename', 'rename']);
      });
    });
  });

  describe('Given one deleted file and two added files of the same content', () => {
    describe('When status runs with copies off', () => {
      it('Then one is renamed and the other stays added', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/e`, TEN_LINES);
        await add(ctx, ['e']);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes.map(({ path, staged }) => [path, staged])).toEqual([
          ['d', 'renamed'],
          ['e', 'added'],
        ]);
      });
    });
  });

  describe('Given a staged diff holding only additions', () => {
    describe('When pairing runs', () => {
      it('Then the same diff object comes back untouched', async () => {
        // Arrange
        const sut = pairStagedRenames;
        const ctx = await seededRepo();
        const staged: TreeDiff = { changes: [addOf('d', await blobId(ctx, TEN_LINES))] };
        // Act
        const result = await sut(ctx, staged, { mode: 'renames', limit: undefined });
        // Assert
        expect(result).toBe(staged);
      });
    });
  });

  describe.each([
    {
      title: 'diff.renames=false',
      fragment: '[diff]\n\trenames = false\n',
      expected: [
        ['c', 'deleted'],
        ['d', 'added'],
      ],
    },
    {
      title: 'diff.renames=true and status.renames=false',
      fragment: '[diff]\n\trenames = true\n[status]\n\trenames = false\n',
      expected: [
        ['c', 'deleted'],
        ['d', 'added'],
      ],
    },
    {
      title: 'diff.renames=false and status.renames=true',
      fragment: '[diff]\n\trenames = false\n[status]\n\trenames = true\n',
      expected: [['d', 'renamed']],
    },
  ])('Given a staged move under $title', ({ fragment, expected }) => {
    describe('When status runs', () => {
      it('Then the pairing follows the slot git keeps', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await appendConfig(ctx, fragment);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(kindsOf(result.changes).sort()).toEqual(expected);
      });
    });
  });

  describe('Given a copy of an unmodified source under diff.renames=copies', () => {
    describe('When status runs', () => {
      it('Then the copy stays added', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[diff]\n\trenames = copies\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/e`, TEN_LINES);
        await add(ctx, ['e']);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(kindsOf(result.changes)).toEqual([['e', 'added']]);
      });
    });
  });

  describe.each([
    { title: 'diff.renames=copies', fragment: '[diff]\n\trenames = copies\n' },
    { title: 'status.renames=copies', fragment: '[status]\n\trenames = copies\n' },
  ])('Given a modified source copied under $title', ({ fragment }) => {
    describe('When status runs', () => {
      it('Then the source stays modified and the copy carries its origin', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, fragment);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/e`, TEN_LINES);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c`, `${TEN_LINES}more\n`);
        await add(ctx, ['c', 'e']);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(
          result.changes.map(({ path, staged, origin }) => ({ path, staged, origin })),
        ).toEqual([
          { path: 'c', staged: 'modified', origin: undefined },
          { path: 'e', staged: 'copied', origin: { path: 'c', score: 100 } },
        ]);
      });
    });
  });

  describe('Given a moved file copied again under diff.renames=copies', () => {
    describe('When status runs', () => {
      it('Then the first destination is copied and the second renamed', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[diff]\n\trenames = copies\n');
        await mv(ctx, ['c'], 'd');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/e`, TEN_LINES);
        await add(ctx, ['e']);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(
          result.changes.map(({ path, staged, origin }) => [path, staged, origin?.path]),
        ).toEqual([
          ['d', 'copied', 'c'],
          ['e', 'renamed', 'c'],
        ]);
      });
    });
  });

  describe('Given two inexact renames under status.renamelimit=1', () => {
    describe('When status runs', () => {
      it('Then nothing pairs and the logger hears no warning', async () => {
        // Arrange
        const ctx = await seededRepo();
        const warnings: string[] = [];
        const loggedCtx = {
          ...ctx,
          logger: { ...ctx.logger, warn: (m: string) => void warnings.push(m) },
        };
        await appendConfig(ctx, '[status]\n\trenamelimit = 1\n');
        await inexactRenames(ctx);
        const sut = status;
        // Act
        const result = await sut(loggedCtx);
        // Assert
        expect(kindsOf(result.changes)).toEqual([
          ['c', 'deleted'],
          ['d', 'added'],
          ['f', 'deleted'],
          ['h', 'added'],
        ]);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given two inexact renames under status.renamelimit=2', () => {
    describe('When status runs', () => {
      it('Then both pair', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[status]\n\trenamelimit = 2\n');
        await inexactRenames(ctx);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(kindsOf(result.changes)).toEqual([
          ['d', 'renamed'],
          ['h', 'renamed'],
        ]);
      });
    });
  });

  describe.each([
    { title: 'a zero status.renamelimit', fragment: '[status]\n\trenamelimit = 0\n', limit: 0 },
    {
      title: 'a negative status.renamelimit',
      fragment: '[status]\n\trenamelimit = -5\n',
      limit: undefined,
    },
    {
      title: 'status.renamelimit=-1 above diff.renamelimit=0',
      fragment: '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = 0\n',
      limit: 0,
    },
  ])('Given $title', ({ fragment, limit }) => {
    describe('When the rename config is read', () => {
      it('Then zero stays the unlimited limit and a negative one falls back to the default', async () => {
        // Arrange
        const sut = readStatusRenameConfig;
        const ctx = await seededRepo();
        await appendConfig(ctx, fragment);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toEqual({ mode: 'renames', limit });
      });
    });
  });

  describe('Given status.renamelimit=-1 above diff.renamelimit=1', () => {
    describe('When status runs', () => {
      it('Then the unset status slot leaves the diff limit in force', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = 1\n');
        await inexactRenames(ctx);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(kindsOf(result.changes)).toEqual([
          ['c', 'deleted'],
          ['d', 'added'],
          ['f', 'deleted'],
          ['h', 'added'],
        ]);
      });
    });
  });

  describe.each([
    {
      title: 'status.renamelimit=5, status.renamelimit=-1, then diff.renamelimit=1',
      fragment: '[status]\n\trenamelimit = 5\n\trenamelimit = -1\n[diff]\n\trenamelimit = 1\n',
      limit: 1,
    },
    {
      title: 'diff.renamelimit=1 then status.renamelimit=-1',
      fragment: '[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = -1\n',
      limit: undefined,
    },
    {
      title: 'diff.renamelimit=1, status.renamelimit=-1, then diff.renamelimit=5',
      fragment:
        '[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = 5\n',
      limit: 5,
    },
    {
      title: 'status.renamelimit=-1, diff.renamelimit=1, then status.renamelimit=7',
      fragment:
        '[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = 1\n[status]\n\trenamelimit = 7\n',
      limit: 7,
    },
    {
      title: 'diff.renamelimit=1 then diff.renamelimit=5',
      fragment: '[diff]\n\trenamelimit = 1\n\trenamelimit = 5\n',
      limit: 1,
    },
  ])('Given $title', ({ fragment, limit }) => {
    describe('When the rename config is read', () => {
      it('Then the limit follows the last write of git slot', async () => {
        // Arrange
        const sut = readStatusRenameConfig;
        const ctx = await seededRepo();
        await appendConfig(ctx, fragment);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result).toEqual({ mode: 'renames', limit });
      });
    });
  });

  describe('Given diff.renames=true followed by a malformed diff.renames', () => {
    describe('When status runs', () => {
      it('Then the first value settles it and the move is renamed', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[diff]\n\trenames = true\n\trenames = maybe\n');
        await mv(ctx, ['c'], 'd');
        // Act
        const result = await sut(ctx);
        // Assert
        expect(kindsOf(result.changes)).toEqual([['d', 'renamed']]);
      });
    });
  });

  describe('Given a malformed status.renames read without the gate', () => {
    describe('When the rename config is read', () => {
      it('Then it throws the bad boolean refusal', async () => {
        // Arrange
        const ctx = await seededRepo();
        await appendConfig(ctx, '[status]\n\trenames = maybe\n');
        // Act
        const error = await readStatusRenameConfig(ctx).catch((e: unknown) => e);
        // Assert
        expect(error).toMatchObject({
          data: { code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'status.renames', value: 'maybe' },
        });
      });
    });
  });

  describe('Given a malformed diff.renamelimit read without the gate', () => {
    describe('When the rename config is read', () => {
      it('Then it throws the bad numeric refusal', async () => {
        // Arrange
        const ctx = await seededRepo();
        await appendConfig(ctx, '[diff]\n\trenamelimit = abc\n');
        // Act
        const error = await readStatusRenameConfig(ctx).catch((e: unknown) => e);
        // Assert
        expect(error).toMatchObject({
          data: {
            code: 'CONFIG_BAD_NUMERIC_VALUE',
            key: 'diff.renamelimit',
            value: 'abc',
            reason: 'invalid unit',
          },
        });
      });
    });
  });

  describe('Given a staged move', () => {
    describe('When a dirty check runs with no pairing', () => {
      it('Then it reports a deletion and an addition', async () => {
        // Arrange
        const sut = statusForDirtyCheck;
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        // Act
        const result = await sut(ctx, { pairing: NO_PAIRING });
        // Assert
        expect(kindsOf(result.changes)).toEqual([
          ['c', 'deleted'],
          ['d', 'added'],
        ]);
      });
    });
  });
});

describe('status intent-to-add entries', () => {
  describe('Given a tracked file moved on disk and the new path marked intent-to-add', () => {
    describe('When status runs', () => {
      it('Then the new path is unstaged renamed from the source, carrying the source index blob', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        const sourceId = (await readIndex(ctx)).entries[0]?.id;
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await intentToAddFile(ctx, 'd', TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            unstaged: 'renamed',
            origin: { path: 'c', score: 100 },
            head: { id: sourceId, mode: REGULAR },
            index: { id: sourceId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a tracked file moved on disk with its last lines rewritten and marked intent-to-add', () => {
    describe('When status runs', () => {
      it('Then the new path is unstaged renamed with the similarity score, the work-tree blob never stored', async () => {
        // Arrange
        const sut = status;
        const ctx = createMemoryContext();
        await init(ctx);
        await writeWork(ctx, 'c', SEQ_ONE_TO_TEN);
        await add(ctx, ['c']);
        await commit(ctx, { message: 'one', author: AUTHOR });
        const sourceId = (await readIndex(ctx)).entries[0]?.id;
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await intentToAddUnstored(ctx, 'd', '1\n2\n3\n4\n5\n6\n7\nX\nY\nZ\n');
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            unstaged: 'renamed',
            origin: { path: 'c', score: 66 },
            head: { id: sourceId, mode: REGULAR },
            index: { id: sourceId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given status.renames=copies and two empty intent-to-add files', () => {
    describe('When status runs', () => {
      it('Then each is added with no origin', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[status]\n\trenames = copies\n');
        await intentToAddFile(ctx, 'p', '');
        await intentToAddFile(ctx, 'q', '');
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          { path: 'p', unstaged: 'added', worktree: { mode: REGULAR } },
          { path: 'q', unstaged: 'added', worktree: { mode: REGULAR } },
        ]);
      });
    });
  });

  describe('Given status.renames=copies, a tracked file edited in the work tree and an intent-to-add copy of its index blob', () => {
    describe('When status runs', () => {
      it('Then the source stays modified and the copy carries the source index blob', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[status]\n\trenames = copies\n');
        const sourceId = (await readIndex(ctx)).entries[0]?.id;
        await writeWork(ctx, 'c', `${TEN_LINES}l11\n`);
        await intentToAddFile(ctx, 'd', TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'c',
            unstaged: 'modified',
            head: { id: sourceId, mode: REGULAR },
            index: { id: sourceId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
          {
            path: 'd',
            unstaged: 'copied',
            origin: { path: 'c', score: 100 },
            head: { id: sourceId, mode: REGULAR },
            index: { id: sourceId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe.each([
    { title: 'status.renames=true and c edited', config: 'true', edit: `${TEN_LINES}l11\n` },
    { title: 'status.renames=copies and c untouched', config: 'copies', edit: TEN_LINES },
  ])('Given $title, d an intent-to-add copy of c index blob', ({ config, edit }) => {
    describe('When status runs', () => {
      it('Then d is unstaged added with no origin', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, `[status]\n\trenames = ${config}\n`);
        await writeWork(ctx, 'c', edit);
        await intentToAddFile(ctx, 'd', TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes.find((change) => change.path === 'd')).toEqual({
          path: 'd',
          unstaged: 'added',
          worktree: { mode: REGULAR },
        });
      });
    });
  });

  describe('Given a tracked file moved on disk under diff.renames=false', () => {
    describe('When status runs', () => {
      it('Then the work-tree column pairs nothing', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[diff]\n\trenames = false\n');
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await intentToAddFile(ctx, 'd', TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          expect.objectContaining({ path: 'c', unstaged: 'deleted' }),
          { path: 'd', unstaged: 'added', worktree: { mode: REGULAR } },
        ]);
      });
    });
  });

  describe('Given a file moved to another directory under the same name with its last lines rewritten', () => {
    describe('When status runs', () => {
      it('Then the new path is unstaged renamed although its blob was never stored', async () => {
        // Arrange
        const sut = status;
        const ctx = createMemoryContext();
        await init(ctx);
        await writeWork(ctx, 'a/f', SEQ_ONE_TO_TEN);
        await add(ctx, ['a/f']);
        await commit(ctx, { message: 'one', author: AUTHOR });
        const sourceId = (await readIndex(ctx)).entries[0]?.id;
        await ctx.fs.rm(`${ctx.layout.workDir}/a/f`);
        await intentToAddUnstored(ctx, 'b/f', '1\n2\n3\n4\n5\n6\n7\nX\nY\nZ\n');
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'b/f',
            unstaged: 'renamed',
            origin: { path: 'a/f', score: 66 },
            head: { id: sourceId, mode: REGULAR },
            index: { id: sourceId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a staged edit of a file then moved on disk and marked intent-to-add', () => {
    describe('When status runs', () => {
      it('Then the source keeps its staged row and the new path renames from its index blob', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        const headId = (await readIndex(ctx)).entries[0]?.id;
        await writeWork(ctx, 'c', `${TEN_LINES}l11\n`);
        await add(ctx, ['c']);
        const stagedId = (await readIndex(ctx)).entries[0]?.id;
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await intentToAddFile(ctx, 'd', `${TEN_LINES}l11\n`);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'c',
            staged: 'modified',
            head: { id: headId, mode: REGULAR },
            index: { id: stagedId, mode: REGULAR },
          },
          {
            path: 'd',
            unstaged: 'renamed',
            origin: { path: 'c', score: 100 },
            head: { id: stagedId, mode: REGULAR },
            index: { id: stagedId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a deleted tracked file and an intent-to-add copy of other content', () => {
    describe('When status runs', () => {
      it('Then the new path is unstaged added with only its work-tree side', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await intentToAddFile(ctx, 'd', FILE_F);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          expect.objectContaining({ path: 'c', unstaged: 'deleted' }),
          { path: 'd', unstaged: 'added', worktree: { mode: REGULAR } },
        ]);
      });
    });
  });

  describe('Given a staged deletion and an intent-to-add copy of other content', () => {
    describe('When status runs', () => {
      it('Then the deletion stays staged and the copy is unstaged added', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await rm(ctx, ['c']);
        await intentToAddFile(ctx, 'd', FILE_F);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          expect.objectContaining({ path: 'c', staged: 'deleted' }),
          { path: 'd', unstaged: 'added', worktree: { mode: REGULAR } },
        ]);
      });
    });
  });

  describe('Given a tracked path removed from the index and re-added as intent-to-add', () => {
    describe('When status runs', () => {
      it('Then it is staged deleted and unstaged added, without an index side', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        const headId = (await readIndex(ctx)).entries[0]?.id;
        await rm(ctx, ['c'], { cached: true });
        await intentToAddFile(ctx, 'c', TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'c',
            staged: 'deleted',
            unstaged: 'added',
            head: { id: headId, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given an intent-to-add path whose file was removed', () => {
    describe('When status runs', () => {
      it('Then it is unstaged deleted, with the placeholder on both the head and index sides', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await intentToAddFile(ctx, 'd', FILE_F);
        await ctx.fs.rm(`${ctx.layout.workDir}/d`);
        const empty = await blobId(ctx, '');
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'd',
            unstaged: 'deleted',
            head: { id: empty, mode: REGULAR },
            index: { id: empty, mode: REGULAR },
          },
        ]);
      });
    });
  });
});

describe('status intent-to-add pairing sources', () => {
  describe('Given status.renames=copies, an unchanged tracked file and an intent-to-add copy of it', () => {
    describe('When status runs', () => {
      it('Then the copy is added with no origin, as git registers no unchanged source', async () => {
        // Arrange
        const sut = status;
        const ctx = await seededRepo();
        await appendConfig(ctx, '[status]\n\trenames = copies\n');
        await intentToAddFile(ctx, 'd', TEN_LINES);
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          { path: 'd', unstaged: 'added', worktree: { mode: REGULAR } },
        ]);
      });
    });
  });

  describe('Given a tracked symlink removed and an intent-to-add symlink to the same target', () => {
    describe('When status runs', () => {
      it('Then the new link is unstaged renamed from the old one, scored on the link text', async () => {
        // Arrange
        const sut = status;
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.symlink('target-of-link', `${ctx.layout.workDir}/L`);
        await add(ctx, ['L']);
        await commit(ctx, { message: 'one', author: AUTHOR });
        const sourceId = (await readIndex(ctx)).entries[0]?.id;
        await ctx.fs.rm(`${ctx.layout.workDir}/L`);
        await ctx.fs.symlink('target-of-link', `${ctx.layout.workDir}/M`);
        await add(ctx, ['M']);
        await markIntentToAdd(ctx, 'M');
        // Act
        const result = await sut(ctx);
        // Assert
        expect(result.changes).toEqual([
          {
            path: 'M',
            unstaged: 'renamed',
            origin: { path: 'L', score: 100 },
            head: { id: sourceId, mode: SYMLINK },
            index: { id: sourceId, mode: SYMLINK },
            worktree: { mode: SYMLINK },
          },
        ]);
      });
    });
  });

  describe('Given a link whose target holds a byte that is not UTF-8, moved and marked intent-to-add', () => {
    describe('When status runs', () => {
      it('Then the new link pairs exactly with the old one', async () => {
        // Arrange
        const sut = status;
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.symlink('to\uDCE9', `${ctx.layout.workDir}/L`);
        await add(ctx, ['L']);
        await commit(ctx, { message: 'one', author: AUTHOR });
        const id = 'f05ef181daf325a2c272e1315d02d43bb4ee978d';
        await ctx.fs.rm(`${ctx.layout.workDir}/L`);
        await ctx.fs.symlink('to\uDCE9', `${ctx.layout.workDir}/M`);
        await add(ctx, ['M']);
        await markIntentToAdd(ctx, 'M');

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.changes).toEqual([
          {
            path: 'M',
            unstaged: 'renamed',
            origin: { path: 'L', score: 100 },
            head: { id, mode: SYMLINK },
            index: { id, mode: SYMLINK },
            worktree: { mode: SYMLINK },
          },
        ]);
      });
    });
  });
});
