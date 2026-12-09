import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { reset } from '../../../../src/application/commands/reset.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import {
  type AuthorIdentity,
  FILE_MODE,
  type ObjectId,
  type RefName,
} from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'a',
  email: 'a@x',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};
const HEAD = 'HEAD' as RefName;
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const treeOf = async (ctx: Context, files: Readonly<Record<string, string>>): Promise<ObjectId> => {
  const entries = [];
  for (const [name, text] of Object.entries(files)) {
    const id = await writeObject(ctx, { type: 'blob', content: enc(text), id: '' as ObjectId });
    entries.push(treeEntry(FILE_MODE.REGULAR, name, id));
  }
  return writeTree(ctx, entries);
};

type Make = (
  name: string,
  files: Readonly<Record<string, string>>,
  parents: ReadonlyArray<ObjectId>,
  seconds: number,
) => Promise<ObjectId>;

const maker =
  (ctx: Context): Make =>
  async (name, files, parents, seconds) =>
    createCommit(ctx, {
      tree: await treeOf(ctx, files),
      parents: [...parents],
      author: { ...AUTHOR, timestamp: seconds },
      committer: { ...AUTHOR, timestamp: seconds },
      message: name,
    });

const line = (word: string): string => `1\n${word}\n3\n`;

/** main sits on `main`, dev on `dev`, and the work tree and index hold main's tree. */
const settle = async (ctx: Context, main: ObjectId, dev: ObjectId): Promise<void> => {
  await updateRef(ctx, 'refs/heads/main' as RefName, main, { reflogMessage: 'setup' });
  await updateRef(ctx, 'refs/heads/dev' as RefName, dev, { reflogMessage: 'setup' });
  await reset(ctx, { mode: 'hard', rev: 'main' });
};

/** M and D, both off O on `f`, crossed by two merges that each keep their first parent's tree. */
const crissCross = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  const make = maker(ctx);
  const o = await make('O', { f: line('base') }, [], 1);
  const m = await make('M', { f: line('M') }, [o], 2);
  const d = await make('D', { f: line('D') }, [o], 3);
  const main = await make('main', { f: line('M') }, [m, d], 4);
  const dev = await make('dev', { f: line('D') }, [d, m], 4);
  await settle(ctx, main, dev);
  return ctx;
};

/** M's change is crossed into both tips; dev then removes the file M added, or restores `f`. */
const crossedThenUndone = async (undo: 'delete' | 'revert'): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  const make = maker(ctx);
  const deleting = undo === 'delete';
  const changed = deleting ? { f: line('base'), n: line('X') } : { f: line('X') };
  const o = await make('O', { f: line('base') }, [], 1);
  const m = await make('M', changed, [o], 2);
  const d = await make('D', { f: line('base'), g: line('g') }, [o], 3);
  const crossed = { ...changed, g: line('g') };
  const main = await make('main', crossed, [m, d], 4);
  const cross = await make('cross', crossed, [d, m], 4);
  const undone = deleting ? { f: line('base'), g: line('g') } : { ...crossed, f: line('base') };
  const dev = await make('dev', undone, [cross], 5);
  await settle(ctx, main, dev);
  return ctx;
};

/** `main` merges the two crossed tips of a criss-cross, and `dev` adds a file on top of it. */
const crissCrossBehindDev = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  const make = maker(ctx);
  const o = await make('O', { f: line('base') }, [], 1);
  const m = await make('M', { f: line('M') }, [o], 2);
  const d = await make('D', { f: line('D') }, [o], 3);
  const crossed = await make('crossed', { f: line('M') }, [m, d], 4);
  const other = await make('other', { f: line('D') }, [d, m], 4);
  const main = await make('main', { f: line('M') }, [crossed, other], 5);
  const dev = await make('dev', { f: line('M'), g: line('g') }, [main], 6);
  await settle(ctx, main, dev);
  return ctx;
};

const stageOneOf = async (ctx: Context, path: string): Promise<string | undefined> => {
  const entry = (await readIndex(ctx)).entries.find(
    (candidate) => candidate.path === path && candidate.flags.stage === 1,
  );
  if (entry === undefined) return undefined;
  const blob = await readObject(ctx, entry.id);
  return blob.type === 'blob' ? dec(blob.content) : undefined;
};

const lastNote = async (ctx: Context): Promise<string | undefined> =>
  (await readReflog(ctx, HEAD)).at(-1)?.message;

const errorData = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => (error as TsgitError).data,
  );

describe('merge over the virtual merge base', () => {
  describe('Given a criss-cross whose two merge bases differ on one file', () => {
    describe('When merging dev', () => {
      it('Then it conflicts and stage 1 is the two bases marked at 9 characters', async () => {
        // Arrange
        const ctx = await crissCross();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'dev', author: AUTHOR, committer: AUTHOR });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stageOneOf(ctx, 'f')).toBe(
          '1\n<<<<<<<<< Temporary merge branch 1\nM\n=========\nD\n>>>>>>>>> Temporary merge branch 2\n3\n',
        );
      });
    });
  });

  describe('Given a criss-cross where dev removed a file the crossed bases hold', () => {
    describe('When merging dev under the resolve strategy', () => {
      it("Then it merges without the in-index merge, as 'resolve'", async () => {
        // Arrange
        const ctx = await crossedThenUndone('delete');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, {
          rev: 'dev',
          strategy: 'resolve',
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        expect(result.kind).toBe('merge');
        expect(await lastNote(ctx)).toBe("merge dev: Merge made by the 'resolve' strategy.");
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual(['f', 'g']);
      });
    });
  });

  describe('Given a criss-cross where dev restored the file the bases changed', () => {
    describe('When merging dev under the resolve strategy', () => {
      it('Then the file conflicts with only our and their stages', async () => {
        // Arrange
        const ctx = await crossedThenUndone('revert');
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, {
          rev: 'dev',
          strategy: 'resolve',
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        expect(result.kind).toBe('conflict');
        const stages = (await readIndex(ctx)).entries
          .filter((entry) => entry.path === 'f')
          .map((entry) => entry.flags.stage);
        expect(stages).toEqual([2, 3]);
      });
    });
  });

  describe('Given a head that is an ancestor of ours behind a criss-cross', () => {
    describe('When merging it', () => {
      it('Then the merge is up to date', async () => {
        // Arrange
        const ctx = await crissCross();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'main^1', author: AUTHOR, committer: AUTHOR });

        // Assert
        expect(result.kind).toBe('up-to-date');
      });
    });
  });

  describe('Given a head that is ahead of ours with a criss-cross behind it', () => {
    describe('When merging it', () => {
      it('Then ours fast-forwards to it', async () => {
        // Arrange
        const ctx = await crissCrossBehindDev();
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, { rev: 'dev', author: AUTHOR, committer: AUTHOR });

        // Assert
        expect(result.kind).toBe('fast-forward');
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual(['f', 'g']);
      });
    });
  });

  describe('Given two unrelated histories', () => {
    describe('When merging without allowing them', () => {
      it('Then it refuses as unrelated histories', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const make = maker(ctx);
        await settle(
          ctx,
          await make('R1', { f: line('R1') }, [], 1),
          await make('R2', { f: line('R2') }, [], 2),
        );
        const sut = mergeRun;

        // Act
        const data = await errorData(sut(ctx, { rev: 'dev', author: AUTHOR, committer: AUTHOR }));

        // Assert
        expect(data).toEqual({ code: 'UNRELATED_HISTORIES' });
      });
    });
  });

  describe('Given two unrelated histories that both add the same file differently', () => {
    describe('When merging them with unrelated histories allowed', () => {
      it('Then the file conflicts without a common stage', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const make = maker(ctx);
        await settle(
          ctx,
          await make('R1', { f: line('R1') }, [], 1),
          await make('R2', { f: line('R2') }, [], 2),
        );
        const sut = mergeRun;

        // Act
        const result = await sut(ctx, {
          rev: 'dev',
          allowUnrelatedHistories: true,
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await stageOneOf(ctx, 'f')).toBeUndefined();
      });
    });
  });
});
