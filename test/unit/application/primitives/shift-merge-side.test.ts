import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { flattenTree } from '../../../../src/application/primitives/flatten-tree.js';
import { serializeAndHash } from '../../../../src/application/primitives/internal/serialize-and-hash.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import * as readTreeModule from '../../../../src/application/primitives/read-tree.js';
import { shiftMergeSide } from '../../../../src/application/primitives/shift-merge-side.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import {
  emptyTreeOid,
  FILE_MODE,
  type ObjectId,
  type TreeEntry,
  treeEntry,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const blob = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, { type: 'blob', content: enc(content), id: '' as ObjectId });
const tree = (ctx: Context, entries: ReadonlyArray<TreeEntry>): Promise<ObjectId> =>
  writeObject(ctx, { type: 'tree', entries, id: '' as ObjectId });

/** Host `{lib/sub/{a,b}, top}` and the bare subproject `{a', b}`. */
async function fixture(ctx: Context) {
  const [a, a2, b, t] = await Promise.all(['a\n', 'a2\n', 'b\n', 't\n'].map((c) => blob(ctx, c)));
  const project = await tree(ctx, [
    treeEntry(FILE_MODE.REGULAR, 'a', a!),
    treeEntry(FILE_MODE.REGULAR, 'b', b!),
  ]);
  const lib = await tree(ctx, [treeEntry(FILE_MODE.DIRECTORY, 'sub', project)]);
  const host = await tree(ctx, [
    treeEntry(FILE_MODE.DIRECTORY, 'lib', lib),
    treeEntry(FILE_MODE.REGULAR, 'top', t!),
  ]);
  const side = await tree(ctx, [
    treeEntry(FILE_MODE.REGULAR, 'a', a2!),
    treeEntry(FILE_MODE.REGULAR, 'b', b!),
  ]);
  return { host, side };
}

const pathsOf = (flat: { readonly entries: ReadonlyMap<string, unknown> } | undefined) =>
  flat === undefined ? undefined : [...flat.entries.keys()].sort();

describe('shiftMergeSide', () => {
  describe.each([
    ['a guessed shift onto the subproject', 'host', 'side', '', ['lib/sub/a', 'lib/sub/b', 'top']],
    [
      'a named shift onto the subproject',
      'host',
      'side',
      'lib/sub/',
      ['lib/sub/a', 'lib/sub/b', 'top'],
    ],
    ['a named shift out of the host', 'side', 'host', 'lib/sub', ['a', 'b']],
    ['a named shift neither tree has', 'host', 'side', 'nope', ['a', 'b']],
  ] as const)('Given %s', (_label, ours, theirs, shift, expected) => {
    describe('When the side is shifted', () => {
      it('Then its paths are re-rooted as git reshapes the tree', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const trees = await fixture(ctx);
        const sut = shiftMergeSide;
        const ourFlat = await flattenTree(ctx, trees[ours]);
        const sideFlat = await flattenTree(ctx, trees[theirs]);

        // Act
        const result = await sut(
          ctx,
          { tree: trees[ours], flat: ourFlat },
          { tree: trees[theirs], flat: sideFlat },
          shift,
        );

        // Assert
        expect(pathsOf(result)).toEqual(expected);
      });
    });
  });

  describe('Given no side tree', () => {
    describe('When a guessed shift splices the empty tree in', () => {
      it('Then the host loses the subproject’s paths', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { host } = await fixture(ctx);
        const sut = shiftMergeSide;

        // Act
        const result = await sut(
          ctx,
          { tree: host, flat: await flattenTree(ctx, host) },
          { tree: undefined, flat: undefined },
          '',
        );

        // Assert
        expect(pathsOf(result)).toEqual(['top']);
      });
    });

    describe('When a named shift removes a prefix from it', () => {
      it('Then the side stays empty', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { side } = await fixture(ctx);
        const sut = shiftMergeSide;
        const host = await tree(ctx, [treeEntry(FILE_MODE.DIRECTORY, 'x', side)]);

        // Act
        const result = await sut(
          ctx,
          { tree: side, flat: await flattenTree(ctx, side) },
          { tree: host, flat: undefined },
          'x',
        );

        // Assert
        expect(pathsOf(result)).toEqual([]);
      });
    });
  });

  describe('Given a host and a side whose trees are scored more than once', () => {
    describe('When a guessed shift lists them', () => {
      it('Then each tree object is read once', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { host, side } = await fixture(ctx);
        const hostFlat = await flattenTree(ctx, host);
        const sideFlat = await flattenTree(ctx, side);
        const readTree = vi.spyOn(readTreeModule, 'readTree');
        const sut = shiftMergeSide;

        // Act
        await sut(ctx, { tree: host, flat: hostFlat }, { tree: side, flat: sideFlat }, '');

        // Assert
        const readIds = readTree.mock.calls.map(([, id]) => id);
        expect(readIds.length).toBeGreaterThan(0);
        expect(readIds).toEqual([...new Set(readIds)]);
      });
    });
  });
});

/** The id git's `splice_tree` gives a tree, computed without writing it. */
const hashedTree = async (ctx: Context, entries: ReadonlyArray<TreeEntry>): Promise<ObjectId> =>
  (await serializeAndHash(ctx, { type: 'tree', entries, id: '' as ObjectId })).id;

const objectIsMissing = async (ctx: Context, id: ObjectId): Promise<boolean> => {
  try {
    await readObject(ctx, id);
    return false;
  } catch (error) {
    if ((error as { data?: { code?: string } }).data?.code !== 'OBJECT_NOT_FOUND') throw error;
    return true;
  }
};

const dir = (name: string, id: ObjectId): TreeEntry => treeEntry(FILE_MODE.DIRECTORY, name, id);

describe('shiftMergeSide splice objects', () => {
  describe.each([
    ['a named shift', 'lib/sub'],
    ['a guessed shift', ''],
  ])('Given %s that grafts the side under a prefix', (_label, shift) => {
    describe('When the side is shifted', () => {
      it('Then the rewritten prefix level and the spliced root are written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { host, side } = await fixture(ctx);
        const top = treeEntry(FILE_MODE.REGULAR, 'top', await blob(ctx, 't\n'));
        const libId = await hashedTree(ctx, [dir('sub', side)]);
        const rootId = await hashedTree(ctx, [dir('lib', libId), top]);
        const sut = shiftMergeSide;
        const before = [await objectIsMissing(ctx, libId), await objectIsMissing(ctx, rootId)];

        // Act
        await sut(
          ctx,
          { tree: host, flat: await flattenTree(ctx, host) },
          { tree: side, flat: await flattenTree(ctx, side) },
          shift,
        );

        // Assert
        const after = [await objectIsMissing(ctx, libId), await objectIsMissing(ctx, rootId)];
        expect({ before, after }).toEqual({ before: [true, true], after: [false, false] });
      });
    });
  });

  describe('Given a host whose prefix levels hold entries beside the path to the side', () => {
    describe('When a named shift grafts the side under that prefix', () => {
      it('Then each spliced level keeps its other entries, as git splices', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { side } = await fixture(ctx);
        const [notes, readme, sub] = await Promise.all(
          ['n\n', 'r\n', 'old\n'].map((content) => blob(ctx, content)),
        );
        const notesEntry = treeEntry(FILE_MODE.REGULAR, 'notes', notes!);
        const readmeEntry = treeEntry(FILE_MODE.REGULAR, 'README', readme!);
        const project = await tree(ctx, [treeEntry(FILE_MODE.REGULAR, 'a', sub!)]);
        const lib = await tree(ctx, [notesEntry, dir('sub', project)]);
        const host = await tree(ctx, [readmeEntry, dir('lib', lib)]);
        const splicedLib = await hashedTree(ctx, [notesEntry, dir('sub', side)]);
        const splicedRoot = await hashedTree(ctx, [readmeEntry, dir('lib', splicedLib)]);
        const sut = shiftMergeSide;

        // Act
        await sut(
          ctx,
          { tree: host, flat: await flattenTree(ctx, host) },
          { tree: side, flat: await flattenTree(ctx, side) },
          'lib/sub',
        );

        // Assert
        const result = [
          await objectIsMissing(ctx, splicedLib),
          await objectIsMissing(ctx, splicedRoot),
        ];
        expect(result).toEqual([false, false]);
      });
    });
  });

  describe('Given an absent side', () => {
    describe('When a guessed shift grafts the empty tree under the prefix', () => {
      it('Then the root written carries the empty tree id at the prefix', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { host } = await fixture(ctx);
        const libId = await hashedTree(ctx, [dir('sub', emptyTreeOid(ctx.hashConfig))]);
        const top = treeEntry(FILE_MODE.REGULAR, 'top', await blob(ctx, 't\n'));
        const rootId = await hashedTree(ctx, [dir('lib', libId), top]);
        const sut = shiftMergeSide;

        // Act
        await sut(
          ctx,
          { tree: host, flat: await flattenTree(ctx, host) },
          { tree: undefined, flat: undefined },
          '',
        );

        // Assert
        expect(await objectIsMissing(ctx, rootId)).toBe(false);
      });
    });
  });

  describe('Given an absent side and a prefix that names the root', () => {
    describe('When a named shift of `/` runs', () => {
      it('Then no tree with an empty entry name is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { host } = await fixture(ctx);
        const hostTree = await readObject(ctx, host);
        const hostEntries = hostTree.type === 'tree' ? hostTree.entries : [];
        const malformed = await hashedTree(ctx, [
          ...hostEntries,
          dir('', emptyTreeOid(ctx.hashConfig)),
        ]);
        const sut = shiftMergeSide;

        // Act
        await sut(
          ctx,
          { tree: host, flat: await flattenTree(ctx, host) },
          { tree: undefined, flat: undefined },
          '/',
        );

        // Assert
        expect(await objectIsMissing(ctx, malformed)).toBe(true);
      });
    });
  });

  describe('Given a side that holds the host under a prefix', () => {
    describe('When a named shift extracts it', () => {
      it('Then no spliced tree is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { host, side } = await fixture(ctx);
        const wrapper = await tree(ctx, [dir('x', host)]);
        const wouldSplice = await hashedTree(ctx, [dir('x', side)]);
        const sut = shiftMergeSide;

        // Act
        await sut(
          ctx,
          { tree: host, flat: await flattenTree(ctx, host) },
          { tree: wrapper, flat: await flattenTree(ctx, wrapper) },
          'x',
        );

        // Assert
        expect(await objectIsMissing(ctx, wouldSplice)).toBe(true);
      });
    });
  });
});
