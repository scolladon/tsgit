import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import { octopusMerge } from '../../../../../src/application/commands/internal/octopus-merge.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import { flattenTree } from '../../../../../src/application/primitives/flatten-tree.js';
import { hasObject } from '../../../../../src/application/primitives/has-object.js';
import { hashBlob } from '../../../../../src/application/primitives/hash-blob.js';
import { readTree } from '../../../../../src/application/primitives/read-tree.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import { decodeEscapingInvalid } from '../../../../../src/domain/objects/encoding.js';
import {
  type AuthorIdentity,
  FILE_MODE,
  type FileMode,
  type FilePath,
  type ObjectId,
} from '../../../../../src/domain/objects/index.js';
import { emptyBlobOid } from '../../../../../src/domain/objects/object-id.js';
import { treeEntry } from '../../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../../src/ports/context.js';

const t: AuthorIdentity = { name: 't', email: 't@t', timestamp: 1, timezoneOffset: '+0000' };

const blob = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: new TextEncoder().encode(content),
  });

type Files = Readonly<Record<string, readonly [content: string, mode?: FileMode]>>;

const commitOf = async (ctx: Context, files: Files, parents: ObjectId[]): Promise<ObjectId> => {
  const entries = await Promise.all(
    Object.entries(files).map(async ([name, [content, mode]]) =>
      treeEntry(mode ?? FILE_MODE.REGULAR, name, await blob(ctx, content)),
    ),
  );
  const tree = await writeTree(ctx, entries);
  return writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: { tree, parents, author: t, committer: t, message: 'c\n', extraHeaders: [] },
  });
};

type Setup = { ctx: Context; head: ObjectId; remotes: { id: ObjectId; name: string }[] };

const setupIn = async (
  ctx: Context,
  ours: Files,
  theirs: Files,
  base: Files = { a: ['a\n'] },
): Promise<Setup> => {
  const root = await commitOf(ctx, base, []);
  const head = await commitOf(ctx, { ...base, ...ours }, [root]);
  const r1 = await commitOf(ctx, { ...base, r1: ['r1\n'] }, [root]);
  const r2 = await commitOf(ctx, { ...base, ...theirs }, [root]);
  return {
    ctx,
    head,
    remotes: [
      { id: r1, name: 'r1' },
      { id: r2, name: 'r2' },
    ],
  };
};

const setup = async (ours: Files, theirs: Files, base: Files = { a: ['a\n'] }): Promise<Setup> => {
  const ctx = createMemoryContext();
  await init(ctx);
  return setupIn(ctx, ours, theirs, base);
};

const setupSha256 = async (ours: Files, theirs: Files): Promise<Setup> => {
  const ctx = createMemoryContext({ algorithm: 'sha256' });
  await init(ctx, { objectFormat: 'sha256' });
  return setupIn(ctx, ours, theirs);
};

const decoded = (conflict: { conflictContent?: Uint8Array } | undefined): string =>
  new TextDecoder().decode(conflict?.conflictContent);

describe('octopusMerge', () => {
  describe('Given the last head adds a file the head added differently and no empty blob in the store', () => {
    describe('When merged', () => {
      it('Then the path conflicts as add-add with our bytes in our mode and no markers', async () => {
        // Arrange
        const { ctx, head, remotes } = await setup({ x: ['ours\n'] }, { x: ['theirs\n'] });
        expect(await hasObject(ctx, emptyBlobOid(ctx.hashConfig))).toBe(false);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(conflict?.type).toBe('add-add');
        expect(conflict?.baseId).toBeUndefined();
        expect(conflict?.mergedMode).toBe(FILE_MODE.REGULAR);
        expect(decoded(conflict)).toBe('ours\n');
      });
    });
  });

  describe('Given the same under a SHA-256 repository with no empty blob', () => {
    describe('When merged', () => {
      it('Then our bytes are kept', async () => {
        // Arrange
        const { ctx, head, remotes } = await setupSha256({ x: ['ours\n'] }, { x: ['theirs\n'] });
        expect(await hasObject(ctx, emptyBlobOid(ctx.hashConfig))).toBe(false);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(conflict?.type).toBe('add-add');
        expect(decoded(conflict)).toBe('ours\n');
      });
    });
  });

  describe('Given the same with the empty blob written to the store', () => {
    describe('When merged', () => {
      it('Then the marked bytes carry the scripted labels', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC');
        const { ctx, head, remotes } = await setup({ x: ['ours\n'] }, { x: ['theirs\n'] });
        await blob(ctx, '');
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(decoded(conflict)).toBe(
          '<<<<<<< .merge_file_AAAAAA\nours\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n',
        );
      });
    });
  });

  describe('Given the SHA-256 twin with the empty blob written to the store', () => {
    describe('When merged', () => {
      it('Then the marked bytes carry the scripted labels', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC');
        const { ctx, head, remotes } = await setupSha256({ x: ['ours\n'] }, { x: ['theirs\n'] });
        await blob(ctx, '');
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(decoded(conflict)).toBe(
          '<<<<<<< .merge_file_AAAAAA\nours\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n',
        );
      });
    });
  });

  describe('Given the head edits a file whose mode the last head changed', () => {
    describe('When merged', () => {
      it("Then git-merge-one-file's permissions conflict leaves it conflicted with the merged bytes", async () => {
        // Arrange
        const { ctx, head, remotes } = await setup(
          { a: ['a2\n'] },
          { a: ['a\n', FILE_MODE.EXECUTABLE] },
        );
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(conflict?.type).toBe('content');
        expect(conflict?.mergedMode).toBe(FILE_MODE.REGULAR);
        expect(new TextDecoder().decode(conflict?.conflictContent)).toBe('a2\n');
      });
    });
  });

  describe('Given both heads edit distinct lines of one file', () => {
    describe('When merged', () => {
      it('Then the merged blob is written and staged', async () => {
        // Arrange
        const base: Files = { f: ['1\n2\n3\n4\n5\n'] };
        const { ctx, head, remotes } = await setup(
          { f: ['1x\n2\n3\n4\n5\n'] },
          { f: ['1\n2\n3\n4\n5x\n'] },
          base,
        );
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const merged = await blob(ctx, '1x\n2\n3\n4\n5x\n');
        const tree = result.kind === 'clean' ? result.tree : undefined;
        expect((await flattenTree(ctx, tree!)).entries.get('f' as FilePath)?.id).toBe(merged);
      });
    });
  });

  describe('Given the head added an empty file the last head added with content', () => {
    describe('When merged', () => {
      it('Then the path conflicts although the empty side merges cleanly, as git-merge-one-file does', async () => {
        // Arrange
        const { ctx, head, remotes } = await setup({ x: [''] }, { x: ['theirs\n'] });
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(conflict?.type).toBe('add-add');
        expect(new TextDecoder().decode(conflict?.conflictContent)).toBe('theirs\n');
      });
    });
  });

  describe('Given conflicts on a path the base held and on a path both heads added', () => {
    describe('When merged', () => {
      it('Then the conflicts come in path order', async () => {
        // Arrange
        const { ctx, head, remotes } = await setup(
          { z: ['ours-z\n'], a: ['ours-a\n'] },
          { z: ['theirs-z\n'], a: ['theirs-a\n'] },
          { z: ['1\n'] },
        );
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        const paths = result.kind === 'conflict' ? result.conflicts.map((c) => c.path) : [];
        expect(paths).toEqual(['a', 'z']);
      });
    });
  });

  describe('Given a last head built on the head after another head was merged', () => {
    describe('When merged', () => {
      it('Then it is merged in rather than fast-forwarded to, keeping the earlier head', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const root = await commitOf(ctx, { a: ['a\n'] }, []);
        const head = await commitOf(ctx, { a: ['a\n'], h: ['h\n'] }, [root]);
        const first = await commitOf(ctx, { a: ['a\n'], r1f: ['r1\n'] }, [root]);
        const last = await commitOf(ctx, { a: ['a\n'], h: ['h\n'], r2f: ['r2\n'] }, [head]);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, [
          { id: first, name: 'r1' },
          { id: last, name: 'r2' },
        ]);

        // Assert
        const tree = result.kind === 'clean' ? result.tree : undefined;
        const paths = tree === undefined ? [] : [...(await flattenTree(ctx, tree)).entries.keys()];
        expect(paths).toEqual(['a', 'h', 'r1f', 'r2f']);
      });
    });
  });

  describe('Given a last head whose history crosses the running result with two merge bases', () => {
    describe('When merged', () => {
      it('Then both bases take part, leaving the path they disagree on conflicted', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const root = await commitOf(ctx, { f: ['0\n'] }, []);
        const left = await commitOf(ctx, { f: ['1\n'] }, [root]);
        const right = await commitOf(ctx, { f: ['2\n'] }, [root]);
        const head = await commitOf(ctx, { f: ['1\n'] }, [left, right]);
        const crossed = await commitOf(ctx, { f: ['2\n'] }, [right, left]);
        const first = await commitOf(ctx, { f: ['0\n'], z: ['z\n'] }, [root]);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, [
          { id: first, name: 'r1' },
          { id: crossed, name: 'crossed' },
        ]);

        // Assert
        const conflict = result.kind === 'conflict' ? result.conflicts[0] : undefined;
        expect(conflict).toMatchObject({ type: 'add-add', path: 'f' });
        expect(conflict?.baseId).toBeUndefined();
      });
    });
  });

  describe('Given a head id naming a blob', () => {
    describe('When merged', () => {
      it('Then it refuses the non-commit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const notCommit = await blob(ctx, 'x');
        const sut = octopusMerge;

        // Act
        const caught = await sut(ctx, notCommit, []).catch((error: unknown) => error);

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'UNEXPECTED_OBJECT_TYPE',
          expected: 'commit',
          actual: 'blob',
        });
      });
    });
  });

  describe('Given a merge the working tree refuses', () => {
    describe('When the last head is merged', () => {
      it('Then it is refused before the merged blob or the merged tree is written', async () => {
        // Arrange
        const base: Files = { f: ['1\n2\n3\n4\n5\n'] };
        const { ctx, head, remotes } = await setup(
          { f: ['1x\n2\n3\n4\n5\n'] },
          { f: ['1\n2\n3\n4\n5x\n'] },
          base,
        );
        const sut = octopusMerge;
        const mergedBlob = await hashBlob(ctx, new TextEncoder().encode('1x\n2\n3\n4\n5x\n'));

        // Act
        const result = await sut(ctx, head, remotes, async () => false);

        // Assert
        expect(result).toEqual({ kind: 'refused' });
        expect(await hasObject(ctx, mergedBlob)).toBe(false);
      });
    });
  });

  describe('Given a merge the working tree admits', () => {
    describe('When the last head is merged', () => {
      it('Then the admission sees the merged entries before they are written', async () => {
        // Arrange
        const base: Files = { f: ['1\n2\n3\n4\n5\n'] };
        const { ctx, head, remotes } = await setup(
          { f: ['1x\n2\n3\n4\n5\n'] },
          { f: ['1\n2\n3\n4\n5x\n'] },
          base,
        );
        const sut = octopusMerge;
        const mergedBlob = await hashBlob(ctx, new TextEncoder().encode('1x\n2\n3\n4\n5x\n'));
        let seen: ObjectId | undefined;

        // Act
        await sut(ctx, head, remotes, async (entries) => {
          seen = entries.get('f' as FilePath)?.id;
          return true;
        });

        // Assert
        expect(seen).toBe(mergedBlob);
        expect(await hasObject(ctx, mergedBlob)).toBe(true);
      });
    });
  });
});

type RawFiles = ReadonlyArray<readonly [name: Uint8Array | string, content: string]>;

const commitOfRaw = async (
  ctx: Context,
  files: RawFiles,
  parents: ObjectId[],
): Promise<ObjectId> => {
  const entries = await Promise.all(
    files.map(async ([name, content]) =>
      treeEntry(FILE_MODE.REGULAR, name, await blob(ctx, content)),
    ),
  );
  const tree = await writeTree(ctx, entries);
  return writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: { tree, parents, author: t, committer: t, message: 'c\n', extraHeaders: [] },
  });
};

const FF_TXT = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
const FF = Uint8Array.of(0xff);
const FF5E = new TextEncoder().encode('\uFF5E');

describe('octopusMerge over non-UTF-8 paths', () => {
  describe('Given a tree holding a non-UTF-8 name that no head touches', () => {
    describe('When three heads are merged', () => {
      it('Then the written tree keeps the raw name bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const base: RawFiles = [
          ['a', 'a\n'],
          [FF_TXT, 'l\n'],
        ];
        const root = await commitOfRaw(ctx, base, []);
        const head = await commitOfRaw(
          ctx,
          [
            ['a', 'a2\n'],
            [FF_TXT, 'l\n'],
          ],
          [root],
        );
        const r1 = await commitOfRaw(ctx, [...base, ['c', 'c\n']], [root]);
        const r2 = await commitOfRaw(ctx, [...base, ['d', 'd\n']], [root]);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, [
          { id: r1, name: 'r1' },
          { id: r2, name: 'r2' },
        ]);

        // Assert
        const tree = result.kind === 'clean' ? await readTree(ctx, result.tree) : undefined;
        const names = tree?.entries.map((entry) => Array.from(entry.nameBytes));
        expect(names).toContainEqual(Array.from(FF_TXT));
      });
    });
  });

  describe('Given the last head adds two names whose byte order differs from UTF-16 order', () => {
    describe('When merged against a head adding them differently', () => {
      it('Then the conflicts come in byte order', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const root = await commitOfRaw(ctx, [['a', 'a\n']], []);
        const ours: RawFiles = [
          ['a', 'a\n'],
          [FF, 'o\n'],
          [FF5E, 'o\n'],
        ];
        const theirs: RawFiles = [
          ['a', 'a\n'],
          [FF, 't\n'],
          [FF5E, 't\n'],
        ];
        const head = await commitOfRaw(ctx, ours, [root]);
        const r1 = await commitOfRaw(
          ctx,
          [
            ['a', 'a\n'],
            ['r1', 'r\n'],
          ],
          [root],
        );
        const r2 = await commitOfRaw(ctx, theirs, [root]);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, [
          { id: r1, name: 'r1' },
          { id: r2, name: 'r2' },
        ]);

        // Assert
        const paths = result.kind === 'conflict' ? result.conflicts.map((c) => c.path) : [];
        expect(paths).toEqual(['\uFF5E', decodeEscapingInvalid(FF)]);
      });
    });
  });
});

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Math.random values that draw each character of `names`, in order. */
const drawsOf = (...names: ReadonlyArray<string>): number[] =>
  names.flatMap((name) => [...name].map((ch) => (ALPHABET.indexOf(ch) + 0.5) / ALPHABET.length));
const scriptDraws = (...names: ReadonlyArray<string>): void => {
  const draws = drawsOf(...names);
  vi.spyOn(Math, 'random').mockImplementation(() => draws.shift() ?? 0);
};

const useDiff3 = async (ctx: Context): Promise<void> => {
  const config = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/config`,
    `${config}[merge]\n\tconflictStyle = diff3\n`,
  );
  invalidateConfigCache(ctx);
};

const BASE_F: Files = { f: ['1\n2\n3\n'] };
const OURS_F: Files = { f: ['1\nours\n3\n'] };
const THEIRS_F: Files = { f: ['1\ntheirs\n3\n'] };

const contentOf = (result: Awaited<ReturnType<typeof octopusMerge>>, path = 'f'): string => {
  const conflict =
    result.kind === 'conflict' ? result.conflicts.find((c) => c.path === path) : undefined;
  return new TextDecoder().decode(conflict?.conflictContent);
};

const MERGE_BYTES =
  '1\n<<<<<<< .merge_file_AAAAAA\nours\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n3\n';
const diff3Bytes = (base: string): string =>
  `1\n<<<<<<< .merge_file_AAAAAA\nours\n||||||| ${base}\n2\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n3\n`;

describe('octopusMerge marker labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a content conflict on the last head', () => {
    describe('When merged', () => {
      it('Then the markers carry the first two draws, ours then theirs', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC');
        const { ctx, head, remotes } = await setup(OURS_F, THEIRS_F, BASE_F);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        expect(contentOf(result)).toBe(MERGE_BYTES);
      });
    });
  });

  describe('Given the same conflict under diff3', () => {
    describe('When merged', () => {
      it('Then the base line carries the third draw', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC');
        const { ctx, head, remotes } = await setup(OURS_F, THEIRS_F, BASE_F);
        await useDiff3(ctx);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        expect(contentOf(result)).toBe(diff3Bytes('.merge_file_CCCCCC'));
      });
    });
  });

  describe('Given two conflicted files', () => {
    describe('When merged', () => {
      it('Then each file carries its own draws', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD', 'EEEEEE', 'FFFFFF');
        const { ctx, head, remotes } = await setup(
          { ...OURS_F, g: ['1\nours\n3\n'] },
          { ...THEIRS_F, g: ['1\ntheirs\n3\n'] },
          { ...BASE_F, g: ['1\n2\n3\n'] },
        );
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        expect(contentOf(result, 'f')).toBe(MERGE_BYTES);
        expect(contentOf(result, 'g')).toBe(
          '1\n<<<<<<< .merge_file_DDDDDD\nours\n=======\ntheirs\n>>>>>>> .merge_file_EEEEEE\n3\n',
        );
      });
    });
  });

  describe('Given a second draw that repeats the first', () => {
    describe('When merged', () => {
      it('Then theirs carries the third draw and the labels differ', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'AAAAAA', 'BBBBBB', 'CCCCCC');
        const { ctx, head, remotes } = await setup(OURS_F, THEIRS_F, BASE_F);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        expect(contentOf(result)).toBe(MERGE_BYTES);
      });
    });
  });

  describe('Given a base draw that repeats ours', () => {
    describe('When merged under diff3', () => {
      it('Then the base line carries the next draw', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'AAAAAA', 'CCCCCC');
        const { ctx, head, remotes } = await setup(OURS_F, THEIRS_F, BASE_F);
        await useDiff3(ctx);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        expect(contentOf(result)).toBe(diff3Bytes('.merge_file_CCCCCC'));
      });
    });
  });

  describe('Given a base draw that repeats theirs', () => {
    describe('When merged under diff3', () => {
      it('Then the base line carries the next draw', async () => {
        // Arrange
        scriptDraws('AAAAAA', 'BBBBBB', 'BBBBBB', 'CCCCCC');
        const { ctx, head, remotes } = await setup(OURS_F, THEIRS_F, BASE_F);
        await useDiff3(ctx);
        const sut = octopusMerge;

        // Act
        const result = await sut(ctx, head, remotes);

        // Assert
        expect(contentOf(result)).toBe(diff3Bytes('.merge_file_CCCCCC'));
      });
    });
  });
});
