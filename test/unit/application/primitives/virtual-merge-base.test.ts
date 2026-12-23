import { describe, expect, it } from 'vitest';

import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { flattenEscapedTree } from '../../../../src/application/primitives/flatten-tree.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { resolveMergeBaseTree } from '../../../../src/application/primitives/virtual-merge-base.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type {
  AuthorIdentity,
  FileMode,
  FilePath,
  ObjectId,
} from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext } from './fixtures.js';

const REGULAR = '100644' as FileMode;
const EXECUTABLE = '100755' as FileMode;
const STRATEGY = { renames: {} } as const;
const IDENTITY: AuthorIdentity = {
  name: 'Alice',
  email: 'a@a.com',
  timestamp: 1700000000,
  timezoneOffset: '+0000',
};

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

const blobOf = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, { type: 'blob', content: enc(content), id: '' as ObjectId });

const treeWith = async (
  ctx: Context,
  files: Readonly<Record<string, string>>,
  mode: FileMode = REGULAR,
): Promise<ObjectId> => {
  const entries = [];
  for (const [name, content] of Object.entries(files)) {
    entries.push(treeEntry(mode, name, await blobOf(ctx, content)));
  }
  return writeTree(ctx, entries);
};

const commitOf = (
  ctx: Context,
  tree: ObjectId,
  timestamp: number,
  parents: ObjectId[],
): Promise<ObjectId> =>
  createCommit(ctx, {
    tree,
    parents,
    author: { ...IDENTITY, timestamp },
    committer: { ...IDENTITY, timestamp },
    message: `c${timestamp}`,
  });

const fileOf = async (ctx: Context, tree: ObjectId | undefined, path: string): Promise<string> => {
  if (tree === undefined) throw new Error('expected a tree');
  const flat = await flattenEscapedTree(ctx, tree);
  const entry = flat.entries.get(path as FilePath);
  if (entry === undefined) throw new Error(`no ${path}`);
  const blob = await readObject(ctx, entry.id);
  if (blob.type !== 'blob') throw new Error('expected a blob');
  return dec(blob.content);
};

const filesOf = async (
  ctx: Context,
  tree: ObjectId | undefined,
): Promise<Record<string, string>> => {
  if (tree === undefined) throw new Error('expected a tree');
  const flat = await flattenEscapedTree(ctx, tree);
  const files: Record<string, string> = {};
  for (const [path, entry] of flat.entries) {
    const blob = await readObject(ctx, entry.id);
    if (blob.type !== 'blob') throw new Error('expected a blob');
    files[path] = dec(blob.content);
  }
  return files;
};

const objectCount = async (ctx: Context): Promise<number> => {
  const root = `${ctx.layout.gitDir}/objects`;
  let count = 0;
  for (const dir of await ctx.fs.readdir(root)) {
    if (dir.isDirectory) count += (await ctx.fs.readdir(`${root}/${dir.name}`)).length;
  }
  return count;
};

const DIFF3 = '[merge]\n  conflictStyle = diff3\n';
const useDiff3 = (ctx: Context): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, DIFF3);
const ABBREV_12 = '[core]\n  abbrev = 12\n';
const useConfig = (ctx: Context, config: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);

/** A root commit `o` with `f = o` and one child per named side, oldest first. */
const siblingsOff = async (ctx: Context, sides: ReadonlyArray<string>) => {
  const o = await commitOf(ctx, await treeWith(ctx, { f: 'o\n' }), 1, []);
  const ids: ObjectId[] = [];
  for (const [i, side] of sides.entries()) {
    ids.push(await commitOf(ctx, await treeWith(ctx, { f: `${side}\n` }), 2 + i, [o]));
  }
  return { o, ids };
};

const MARKED_PAIR = (first: string, second: string): string =>
  `<<<<<<<<< Temporary merge branch 1\n${first}=========\n${second}>>>>>>>>> Temporary merge branch 2\n`;

describe('resolveMergeBaseTree', () => {
  describe('Given no merge base', () => {
    describe('When resolving the merge base tree', () => {
      it('Then it answers no tree and the empty tree label', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [], STRATEGY);

        // Assert
        expect(result).toEqual({ tree: undefined, label: 'empty tree' });
      });
    });
  });

  describe('Given one merge base', () => {
    describe('When resolving the merge base tree', () => {
      it('Then it answers that commit tree and its 7-char abbreviation', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await treeWith(ctx, { f: 'x\n' });
        const base = await commitOf(ctx, tree, 1, []);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [base], STRATEGY);

        // Assert
        expect(result).toEqual({ tree, label: base.slice(0, 7) });
      });
    });
  });

  describe('Given one merge base and core.abbrev = 12', () => {
    describe('When resolving the merge base tree', () => {
      it('Then it labels the base with 12 characters', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await useConfig(ctx, ABBREV_12);
        const tree = await treeWith(ctx, { f: 'x\n' });
        const base = await commitOf(ctx, tree, 1, []);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [base], STRATEGY);

        // Assert
        expect(result).toEqual({ tree, label: base.slice(0, 12) });
      });
    });
  });

  describe('Given two merge bases, core.abbrev = 12 and diff3', () => {
    describe('When resolving the merge base tree', () => {
      it('Then the folded base inside the marker block has 12 characters', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await useConfig(ctx, `${DIFF3}${ABBREV_12}`);
        const { o, ids } = await siblingsOff(ctx, ['m', 'd']);
        const [older, newer] = ids as [ObjectId, ObjectId];
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [newer, older], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toContain(`\n||||||||| ${o.slice(0, 12)}\no\n`);
      });
    });
  });

  describe('Given a merge base that is not a commit', () => {
    describe('When resolving the merge base tree', () => {
      it('Then it refuses with the unexpected object type', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await treeWith(ctx, { f: 'x\n' });
        const sut = resolveMergeBaseTree;

        // Act
        const error = await sut(ctx, [tree], STRATEGY).catch((e: unknown) => e);

        // Assert
        expect(error).toBeInstanceOf(TsgitError);
        expect((error as TsgitError).data).toMatchObject({ expected: 'commit', actual: 'tree' });
      });
    });
  });

  describe('Given two merge bases off one ancestor', () => {
    describe('When resolving the merge base tree', () => {
      it('Then branch 1 is the older base and the markers are 9 wide', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { ids } = await siblingsOff(ctx, ['m', 'd']);
        const [older, newer] = ids as [ObjectId, ObjectId];
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [newer, older], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(MARKED_PAIR('m\n', 'd\n'));
        expect(result.label).toBe('merged common ancestors');
      });

      it('Then swapping the order swaps the sides inside', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { ids } = await siblingsOff(ctx, ['m', 'd']);
        const [older, newer] = ids as [ObjectId, ObjectId];
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [older, newer], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(MARKED_PAIR('d\n', 'm\n'));
      });
    });
  });

  describe('Given three merge bases off one ancestor', () => {
    describe('When resolving the merge base tree', () => {
      it('Then each fold nests the previous one, folding oldest first', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { ids } = await siblingsOff(ctx, ['c', 'a', 'b']);
        const [c, a, b] = ids as [ObjectId, ObjectId, ObjectId];
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [b, a, c], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(
          `<<<<<<<<< Temporary merge branch 1\n${MARKED_PAIR('c\n', 'a\n')}=========\nb\n>>>>>>>>> Temporary merge branch 2\n`,
        );
      });

      it('Then the order given alone decides the fold, whatever the dates', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { ids } = await siblingsOff(ctx, ['a', 'b', 'c']);
        const [a, b, c] = ids as [ObjectId, ObjectId, ObjectId];
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [a, b, c], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(
          `<<<<<<<<< Temporary merge branch 1\n${MARKED_PAIR('c\n', 'b\n')}=========\na\n>>>>>>>>> Temporary merge branch 2\n`,
        );
      });

      it('Then under diff3 every fold carries the ancestor abbreviation as its base', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await useDiff3(ctx);
        const { o, ids } = await siblingsOff(ctx, ['c', 'a', 'b']);
        const [c, a, b] = ids as [ObjectId, ObjectId, ObjectId];
        const base = o.slice(0, 7);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [b, a, c], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(
          [
            '<<<<<<<<< Temporary merge branch 1',
            '<<<<<<<<< Temporary merge branch 1',
            'c',
            `||||||||| ${base}`,
            'o',
            '=========',
            'a',
            '>>>>>>>>> Temporary merge branch 2',
            `||||||||| ${base}`,
            'o',
            '=========',
            'b',
            '>>>>>>>>> Temporary merge branch 2',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given two criss-cross bases whose own bases are two commits', () => {
    describe('When resolving the merge base tree', () => {
      const buildS4 = async (ctx: Context) => {
        const tree = (f: string) => treeWith(ctx, { f: `${f}\n` });
        const o = await commitOf(ctx, await tree('o'), 1, []);
        const b1 = await commitOf(ctx, await tree('B1'), 2, [o]);
        const a1 = await commitOf(ctx, await tree('A1'), 3, [o]);
        const a3 = await commitOf(ctx, await tree('a3'), 4, [a1, b1]);
        const b3 = await commitOf(ctx, await tree('b3'), 5, [b1, a1]);
        return { o, a3, b3 };
      };

      it('Then the nested virtual base is the 11-wide block under diff3', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await useDiff3(ctx);
        const { o, a3, b3 } = await buildS4(ctx);
        const base = o.slice(0, 7);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [a3, b3], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(
          [
            '<<<<<<<<< Temporary merge branch 1',
            'b3',
            '||||||||| merged common ancestors',
            '<<<<<<<<<<< Temporary merge branch 1',
            'B1',
            `||||||||||| ${base}`,
            'o',
            '===========',
            'A1',
            '>>>>>>>>>>> Temporary merge branch 2',
            '=========',
            'a3',
            '>>>>>>>>> Temporary merge branch 2',
            '',
          ].join('\n'),
        );
        expect(result.label).toBe('merged common ancestors');
      });
    });
  });

  describe('Given two unrelated bases', () => {
    describe('When resolving the merge base tree', () => {
      const unrelated = async (ctx: Context) => {
        const r1 = await commitOf(ctx, await treeWith(ctx, { f: '1\nR1\n3\n' }), 1, []);
        const r2 = await commitOf(ctx, await treeWith(ctx, { f: '1\nR2\n3\n' }), 2, []);
        return [r2, r1] as const;
      };

      it('Then the inner merge has no base and keeps the common lines out of the block', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const bases = await unrelated(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, bases, STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(`1\n${MARKED_PAIR('R1\n', 'R2\n')}3\n`);
      });

      it('Then under diff3 the block names the empty tree as its base', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await useDiff3(ctx);
        const bases = await unrelated(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, bases, STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toContain('||||||||| empty tree\n');
      });
    });
  });

  describe('Given two bases whose inner merge equals an existing tree', () => {
    describe('When resolving the merge base tree', () => {
      it('Then it answers branch 1 tree and stores no new object', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const executable = await treeWith(ctx, { f: 'same\n' }, EXECUTABLE);
        const regular = await treeWith(ctx, { f: 'same\n' }, REGULAR);
        const older = await commitOf(ctx, executable, 1, []);
        const newer = await commitOf(ctx, regular, 2, []);
        const before = await objectCount(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [newer, older], STRATEGY);

        // Assert
        expect(result.tree).toBe(executable);
        expect(await objectCount(ctx)).toBe(before);
      });
    });
  });

  describe('Given a -X variant in the strategy', () => {
    describe('When resolving the merge base tree', () => {
      it('Then the virtual base keeps the markers', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { ids } = await siblingsOff(ctx, ['m', 'd']);
        const [older, newer] = ids as [ObjectId, ObjectId];
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [newer, older], {
          renames: {},
          variant: 'theirs',
        });

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(MARKED_PAIR('m\n', 'd\n'));
      });
    });
  });
  describe('Given whitespace-ignoring and algorithm settings in the strategy', () => {
    describe('When resolving the merge base tree', () => {
      it('Then the inner merge reads lines under the whitespace key', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const o = await commitOf(ctx, await treeWith(ctx, { f: 'a b\n' }), 1, []);
        const spaced = await commitOf(ctx, await treeWith(ctx, { f: 'a  b\n' }), 2, [o]);
        const changed = await commitOf(ctx, await treeWith(ctx, { f: 'X\n' }), 3, [o]);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [changed, spaced], {
          renames: {},
          lineKey: { mode: 'all', ignoreCrAtEol: false },
        });

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe('X\n');
      });

      /** Bases whose virtual base differs between myers and the default (histogram). */
      const algorithmSensitiveBases = async (ctx: Context): Promise<[ObjectId, ObjectId]> => {
        const o = await commitOf(ctx, await treeWith(ctx, { f: 'b\na\nc\na\nb\n' }), 1, []);
        const side = await commitOf(ctx, await treeWith(ctx, { f: 'a\na\na\nb\nc\n' }), 2, [o]);
        const main = await commitOf(ctx, await treeWith(ctx, { f: 'b\na\na\nc\na\nb\n' }), 3, [o]);
        return [main, side];
      };

      it('Then the inner merge runs under the named diff algorithm', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const bases = await algorithmSensitiveBases(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, bases, { renames: {}, diffAlgorithm: 'myers' });

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(
          'a\na\n<<<<<<<<< Temporary merge branch 1\n=========\nc\n>>>>>>>>> Temporary merge branch 2\na\nb\nc\n',
        );
      });

      it('Then the inner merge runs under the default algorithm without a named one', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const bases = await algorithmSensitiveBases(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, bases, STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(
          'a\na\n<<<<<<<<< Temporary merge branch 1\na\nb\n=========\n>>>>>>>>> Temporary merge branch 2\nc\n',
        );
      });
    });
  });

  describe('Given a file one base renames and the other edits', () => {
    describe('When resolving the merge base tree', () => {
      const block = (edited?: number, first = 'f'): string =>
        Array.from(
          { length: 8 },
          (_, i) => `${first}${i + 1}${i + 1 === edited ? ' edited' : ''}\n`,
        ).join('');

      const renameOff = async (ctx: Context, renamedAs: string, edit: number) => {
        const o = await commitOf(ctx, await treeWith(ctx, { f: block() }), 1, []);
        const d = await commitOf(ctx, await treeWith(ctx, { f: block(edit) }), 2, [o]);
        const m = await commitOf(ctx, await treeWith(ctx, { g: renamedAs }), 3, [o]);
        return { d, m };
      };

      it('Then with renames off the inner merge sees a modify and a delete', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, m } = await renameOff(ctx, block(), 3);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], { renames: { detect: false } });

        // Assert
        expect(await filesOf(ctx, result.tree)).toEqual({ f: block(), g: block() });
      });

      it('Then a 95% threshold leaves a rename with one edited line unpaired', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, m } = await renameOff(ctx, block(1), 8);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], { renames: { threshold: 47_482 } });

        // Assert
        expect(await filesOf(ctx, result.tree)).toEqual({ f: block(), g: block(1) });
      });

      it('Then the default threshold pairs the rename and merges both edits', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, m } = await renameOff(ctx, block(1), 8);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], STRATEGY);

        // Assert
        expect(await filesOf(ctx, result.tree)).toEqual({
          g: block(1).replace('f8', 'f8 edited'),
        });
      });
    });
  });

  describe('Given one base renaming a directory and the other adding a file into it', () => {
    describe.each([
      ['by default', ''],
      ['with merge.directoryRenames=true', '[merge]\n  directoryRenames = true\n'],
    ])('When the merge base is resolved %s', (_label, config) => {
      it('Then the inner merge moves nothing into the new directory', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
        const o = await commitOf(ctx, await treeWith(ctx, { 'a/x': 'x\n', 'a/y': 'y\n' }), 1, []);
        const d = await commitOf(
          ctx,
          await treeWith(ctx, { 'a/x': 'x\n', 'a/y': 'y\n', 'a/new': 'n\n' }),
          2,
          [o],
        );
        const m = await commitOf(ctx, await treeWith(ctx, { 'b/x': 'x\n', 'b/y': 'y\n' }), 3, [o]);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], STRATEGY);

        // Assert
        expect(await filesOf(ctx, result.tree)).toEqual({
          'a/new': 'n\n',
          'b/x': 'x\n',
          'b/y': 'y\n',
        });
      });
    });
  });

  describe('Given a text=auto attribute and one base rewriting line endings', () => {
    describe('When resolving the merge base tree', () => {
      const attributed = (content: string): Record<string, string> => ({
        '.gitattributes': '* text=auto\n',
        f: content,
      });
      const crlf = 'A\r\nb\r\nc\r\nd\r\ne\r\n';

      const bases = async (ctx: Context) => {
        const o = await commitOf(ctx, await treeWith(ctx, attributed('a\nb\nc\nd\ne\n')), 1, []);
        const d = await commitOf(ctx, await treeWith(ctx, attributed('a\nb\nc\nd\nE\n')), 2, [o]);
        const m = await commitOf(ctx, await treeWith(ctx, attributed(crlf)), 3, [o]);
        return { d, m };
      };

      it('Then renormalize merges both edits into one LF file', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, m } = await bases(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], { renames: {}, renormalize: true });

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe('A\nb\nc\nd\nE\n');
      });

      it('Then without renormalize the file conflicts whole under 9-wide markers', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, m } = await bases(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], STRATEGY);

        // Assert
        expect(await fileOf(ctx, result.tree, 'f')).toBe(MARKED_PAIR('a\nb\nc\nd\nE\n', crlf));
      });
    });
  });

  describe('Given a subtree shift in the strategy', () => {
    describe('When resolving the merge base tree', () => {
      const nested = async (ctx: Context, content: string): Promise<ObjectId> => {
        const sub = await treeWith(ctx, { f: content });
        const root = await blobOf(ctx, 't\n');
        return writeTree(ctx, [
          treeEntry(REGULAR, 't', root),
          treeEntry('040000' as FileMode, 'sub', sub),
        ]);
      };

      const readIn = async (ctx: Context) => {
        const r = await commitOf(ctx, await treeWith(ctx, { f: '1\nbase\n3\n' }), 1, []);
        const t = await commitOf(ctx, await treeWith(ctx, { t: 't\n' }), 1, []);
        const joined = await nested(ctx, '1\nbase\n3\n');
        const joinedAt = await commitOf(ctx, joined, 2, [t, r]);
        const d = await commitOf(ctx, await treeWith(ctx, { f: '1\nD\n3\n' }), 3, [r]);
        const m = await commitOf(ctx, await nested(ctx, '1\nM\n3\n'), 4, [joinedAt]);
        return { d, m };
      };

      it('Then branch 1 keeps its shape and the other side is lined up with it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, m } = await readIn(ctx);
        const sut = resolveMergeBaseTree;

        // Act
        const result = await sut(ctx, [m, d], { renames: {}, subtreeShift: '' });

        // Assert
        expect(await filesOf(ctx, result.tree)).toEqual({
          f: `1\n${MARKED_PAIR('D\n', 'M\n')}3\n`,
        });
      });
    });
  });
});
