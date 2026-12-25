import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { resolveRevision } from '../../../../src/application/commands/rev-parse.js';
import { show } from '../../../../src/application/commands/show.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { AuthorIdentity, ObjectId, TagData } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { writeSyntheticPackIn } from '../primitives/pack-fixture.js';

const author: AuthorIdentity = {
  name: 'A U Thor',
  email: 'author@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const seedTwoCommits = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'l1\nl2\nl3\nl4\nl5\n');
  await add(ctx, ['a.txt']);
  await commit(ctx, { message: 'first', author });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'l1\nl2\nL3\nl4\nl5\n');
  await add(ctx, ['a.txt']);
  await commit(ctx, { message: 'second', author });
  return ctx;
};

const writeAnnotatedTag = (ctx: Context, target: ObjectId): Promise<ObjectId> => {
  const data: TagData = {
    object: target,
    objectType: 'commit',
    tagName: 'v1.0',
    tagger: author,
    message: 'release one\n',
    extraHeaders: [],
  };
  return writeObject(ctx, { type: 'tag', id: '' as ObjectId, data });
};

describe('show', () => {
  describe('Given a repository at HEAD, When show() runs with no rev', () => {
    it('Then it returns the HEAD commit with its structured patch', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const head = await resolveRevision(ctx, 'HEAD');

      // Act
      const result = await show(ctx);

      // Assert
      expect(result.kind).toBe('commit');
      if (result.kind !== 'commit') throw new Error('expected commit');
      expect(result.id).toBe(head);
      expect(result.commit.message).toBe('second\n');
      expect(result.patch?.changes).toEqual([
        expect.objectContaining({ type: 'modify', path: 'a.txt' }),
      ]);
    });
  });

  describe('Given a root commit, When show() runs on it', () => {
    it('Then the patch is computed against the empty tree (an add)', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const root = await resolveRevision(ctx, 'HEAD~1');

      // Act
      const result = await show(ctx, root);

      // Assert
      if (result.kind !== 'commit') throw new Error('expected commit');
      expect(result.patch?.changes).toEqual([
        expect.objectContaining({ type: 'add', newPath: 'a.txt' }),
      ]);
    });
  });

  describe('Given a shallow boundary hand-written over a non-root commit, When show() runs on it', () => {
    it('Then parents are empty and the patch is against the empty tree (a full add)', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const head = await resolveRevision(ctx, 'HEAD');
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${head}\n`);

      // Act
      const result = await show(ctx, head);

      // Assert
      if (result.kind !== 'commit') throw new Error('expected commit');
      expect(result.commit.parents).toEqual([]);
      expect(result.patch?.changes).toEqual([
        expect.objectContaining({ type: 'add', newPath: 'a.txt' }),
      ]);
    });
  });

  describe('Given a commit touching a nested directory, When show() runs', () => {
    it('Then the patch recurses to the per-file change', async () => {
      // Arrange — a commit whose tree has a sub-directory; the single-level
      // tree diff would surface `sub` as a tree-add, so this pins the flatten.
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/b.txt`, 'nested\n');
      await add(ctx, ['sub/b.txt']);
      await commit(ctx, { message: 'add nested', author });

      // Act
      const result = await show(ctx);

      // Assert
      if (result.kind !== 'commit') throw new Error('expected commit');
      expect(result.patch?.changes).toEqual([
        expect.objectContaining({ type: 'add', newPath: 'sub/b.txt' }),
      ]);
    });
  });

  describe('Given withStat, When show() runs on a commit', () => {
    it('Then the patch changes carry per-file line counts', async () => {
      // Arrange
      const ctx = await seedTwoCommits();

      // Act — line 3 changed in a 5-line file: one added, one deleted.
      const result = await show(ctx, 'HEAD', { withStat: true });

      // Assert
      if (result.kind !== 'commit' || result.patch === undefined) {
        throw new Error('expected a commit with a patch');
      }
      expect(result.patch.changes[0]).toMatchObject({ added: 1, deleted: 1, binary: false });
    });
  });

  describe('Given withStat omitted, When show() runs on a commit', () => {
    it('Then the patch changes carry no count fields', async () => {
      // Arrange
      const ctx = await seedTwoCommits();

      // Act
      const result = await show(ctx, 'HEAD');

      // Assert
      if (result.kind !== 'commit' || result.patch === undefined) {
        throw new Error('expected a commit with a patch');
      }
      expect(result.patch.changes[0]).not.toHaveProperty('added');
    });
  });

  describe('Given a tree-ish rev, When show() runs', () => {
    it('Then it returns the tree entries', async () => {
      // Arrange
      const ctx = await seedTwoCommits();

      // Act
      const result = await show(ctx, 'HEAD^{tree}');

      // Assert
      expect(result.kind).toBe('tree');
      if (result.kind !== 'tree') throw new Error('expected tree');
      expect(result.entries.map((e) => e.name)).toContain('a.txt');
    });
  });

  describe('Given the same tree listed twice, When show() runs', () => {
    it('Then both results are returned (no commit-style de-duplication)', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const tree = await resolveRevision(ctx, 'HEAD^{tree}');

      // Act
      const result = await show(ctx, [tree, tree]);

      // Assert — structured output returns one result per input rev, in order.
      expect(result).toHaveLength(2);
      expect(result.every((r) => r.kind === 'tree')).toBe(true);
    });
  });

  describe('Given a blob rev, When show() runs', () => {
    it('Then the raw blob content is returned', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const tree = await readObject(ctx, await resolveRevision(ctx, 'HEAD^{tree}'));
      if (tree.type !== 'tree') throw new Error('expected tree');
      const blobId = tree.entries.find((e) => e.name === 'a.txt')?.id;
      if (blobId === undefined) throw new Error('a.txt missing');

      // Act
      const result = await show(ctx, blobId);

      // Assert
      expect(result.kind).toBe('blob');
      if (result.kind !== 'blob') throw new Error('expected blob');
      expect(decode(result.content)).toBe('l1\nl2\nL3\nl4\nl5\n');
    });
  });

  describe('Given an annotated tag, When show() runs', () => {
    it('Then the tag data plus the recursed target commit are returned', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const head = await resolveRevision(ctx, 'HEAD');
      const tagId = await writeAnnotatedTag(ctx, head);
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/v1.0`, `${tagId}\n`);

      // Act
      const result = await show(ctx, 'v1.0');

      // Assert
      expect(result.kind).toBe('tag');
      if (result.kind !== 'tag') throw new Error('expected tag');
      expect(result.id).toBe(tagId);
      expect(result.tag.tagName).toBe('v1.0');
      expect(result.target.kind).toBe('commit');
      expect(result.target.id).toBe(head);
    });
  });

  describe('Given a merge commit, When show() runs', () => {
    it('Then one diff per parent is returned and no single patch', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const head = await resolveRevision(ctx, 'HEAD');
      const root = await resolveRevision(ctx, 'HEAD~1');
      const headData = await readObject(ctx, head);
      if (headData.type !== 'commit') throw new Error('expected commit');
      const mergeId = await writeObject(ctx, {
        type: 'commit',
        id: '' as ObjectId,
        data: {
          tree: headData.data.tree,
          parents: [head, root],
          author,
          committer: author,
          message: 'merge feature',
          extraHeaders: [],
        },
      });

      // Act
      const result = await show(ctx, mergeId);

      // Assert
      if (result.kind !== 'commit') throw new Error('expected commit');
      expect(result.patch).toBeUndefined();
      expect(result.perParent).toHaveLength(2);
      // Merge tree == head's tree: diff vs head is empty; diff vs root carries the change.
      expect(result.perParent?.[0]?.changes).toEqual([]);
      expect(result.perParent?.[1]?.changes).toEqual([
        expect.objectContaining({ type: 'modify', path: 'a.txt' }),
      ]);
    });
  });

  describe('Given a commit whose encoding header names ISO-8859-1', () => {
    describe('When show() runs', () => {
      it.each([
        { label: 'a single-parent commit', parentRevs: ['HEAD'] },
        { label: 'a merge commit', parentRevs: ['HEAD', 'HEAD~1'] },
      ])(
        'Then $label returns converted names and message and keeps the header',
        async ({ parentRevs }) => {
          // Arrange
          const ctx = await seedTwoCommits();
          const head = await readObject(ctx, await resolveRevision(ctx, 'HEAD'));
          if (head.type !== 'commit') throw new Error('expected commit');
          const parents: ObjectId[] = [];
          for (const rev of parentRevs) parents.push(await resolveRevision(ctx, rev));
          const stored: AuthorIdentity = { ...author, name: 'J\uDCE9', email: 'a\uDCE9@x' };
          const encoding = { key: 'encoding', value: 'ISO-8859-1' };
          const id = await writeObject(ctx, {
            type: 'commit',
            id: '' as ObjectId,
            data: {
              tree: head.data.tree,
              parents,
              author: stored,
              committer: stored,
              message: 'caf\uDCE9\n',
              extraHeaders: [encoding],
            },
          });
          const sut = show;

          // Act
          const result = await sut(ctx, id);

          // Assert
          if (result.kind !== 'commit') throw new Error('expected commit');
          const converted: AuthorIdentity = { ...author, name: 'J\xE9', email: 'a\xE9@x' };
          expect(result.commit).toEqual({
            tree: head.data.tree,
            parents,
            author: converted,
            committer: converted,
            message: 'caf\xE9\n',
            extraHeaders: [encoding],
          });
        },
      );
    });
  });

  describe('Given an annotated tag whose message holds a byte outside UTF-8', () => {
    describe('When show() runs', () => {
      it('Then the tag message keeps the byte as an escape', async () => {
        // Arrange
        const ctx = await seedTwoCommits();
        const tagId = await writeObject(ctx, {
          type: 'tag',
          id: '' as ObjectId,
          data: {
            object: await resolveRevision(ctx, 'HEAD'),
            objectType: 'commit',
            tagName: 'v1.0',
            tagger: author,
            message: 'caf\uDCE9\n',
            extraHeaders: [],
          },
        });
        const sut = show;

        // Act
        const result = await sut(ctx, tagId);

        // Assert
        if (result.kind !== 'tag') throw new Error('expected tag');
        expect(result.tag.message).toBe('caf\uDCE9\n');
      });
    });
  });

  describe('Given multiple revs, When show() runs', () => {
    it('Then one result per rev is returned in order', async () => {
      // Arrange
      const ctx = await seedTwoCommits();
      const head = await resolveRevision(ctx, 'HEAD');
      const root = await resolveRevision(ctx, 'HEAD~1');

      // Act
      const result = await show(ctx, [head, root]);

      // Assert
      expect(result).toHaveLength(2);
      expect(result[0]?.id).toBe(head);
      expect(result[1]?.id).toBe(root);
    });
  });

  describe('Given an empty rev list, When show() runs', () => {
    it('Then an empty array is returned', async () => {
      // Arrange
      const ctx = await seedTwoCommits();

      // Act
      const result = await show(ctx, []);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given an unresolvable rev, When show() runs', () => {
    it('Then it propagates the resolution error', async () => {
      // Arrange
      const ctx = await seedTwoCommits();

      // Act
      let caught: unknown;
      try {
        await show(ctx, 'no-such-rev');
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { data?: { code?: string } }).data?.code).toBe('OBJECT_NOT_FOUND');
    });
  });
});

describe('show — remote.promisor guard', () => {
  describe('Given remote.origin.promisor holds a value git refuses', () => {
    describe('When show runs on HEAD', () => {
      it('Then throws CONFIG_BAD_BOOLEAN_VALUE naming remote.origin.promisor', async () => {
        // Arrange
        const ctx = await seedTwoCommits();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[remote "origin"]\n\tpromisor = maybe\n',
        );
        __resetConfigCacheForTests();

        // Act
        let caught: unknown;
        try {
          await show(ctx, 'HEAD');
        } catch (err) {
          caught = err;
        }

        // Assert — each field individually (mutation-resistant)
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; key: string; value: string };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('remote.origin.promisor');
        expect(data.value).toBe('maybe');
      });
    });
  });
});

const PRIMARY_OBJECTS = '/repo/.git/objects';
const ALT_OBJECTS = '/repo/alt/objects';
const ENC = new TextEncoder();
const FLIPPED_SIGNATURE_MIDX = Uint8Array.from([
  0x00,
  0x49,
  0x44,
  0x58,
  1,
  1,
  1,
  0,
  ...new Array(8).fill(0),
]);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const COMMIT_BYTES = ENC.encode(
  `tree ${EMPTY_TREE}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\nm\n`,
);

const contextWithCorruptAlternate = async (): Promise<Context> => {
  const ctx = createMemoryContext({
    files: {
      '/repo/.git/HEAD': ENC.encode('ref: refs/heads/main\n'),
      [`${PRIMARY_OBJECTS}/info/alternates`]: ENC.encode(`${ALT_OBJECTS}\n`),
    },
  });
  await ctx.fs.mkdir(ALT_OBJECTS);
  await ctx.fs.write(`${ALT_OBJECTS}/pack/multi-pack-index`, FLIPPED_SIGNATURE_MIDX);
  return ctx;
};

const packedIds = async (
  ctx: Context,
  entries: Parameters<typeof writeSyntheticPackIn>[3],
): Promise<ReadonlyArray<ObjectId>> =>
  (await writeSyntheticPackIn(ctx, PRIMARY_OBJECTS, 'p', entries)) as ReadonlyArray<ObjectId>;

const rejectionData = async (attempt: Promise<unknown>): Promise<unknown> => {
  try {
    await attempt;
  } catch (error) {
    return (error as TsgitError).data;
  }
  return undefined;
};

describe('show in git stream order', () => {
  describe('Given a small packed blob and a corrupt alternate', () => {
    describe('When show() runs on the blob', () => {
      it('Then the alternate is reached', async () => {
        // Arrange
        const ctx = await contextWithCorruptAlternate();
        const [id] = await packedIds(ctx, [
          { kind: 'base', type: 'blob', content: ENC.encode('small') },
        ]);

        // Act
        const result = await rejectionData(show(ctx, id as string));

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_MULTI_PACK_INDEX' });
      });
    });
  });

  describe('Given a tag over a small packed blob and a corrupt alternate', () => {
    describe('When show() runs on the tag', () => {
      it('Then the target blob read reaches the alternate', async () => {
        // Arrange
        const ctx = await contextWithCorruptAlternate();
        const [blobId] = await packedIds(ctx, [
          { kind: 'base', type: 'blob', content: ENC.encode('small') },
        ]);
        const tag = ENC.encode(`object ${blobId}\ntype blob\ntag t\ntagger A <a@b> 1 +0000\n\nm\n`);
        const [tagId] = await writeSyntheticPackIn(ctx, PRIMARY_OBJECTS, 'q', [
          { kind: 'base', type: 'tag', content: tag },
        ]);

        // Act
        const result = await rejectionData(show(ctx, tagId as string));

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_MULTI_PACK_INDEX' });
      });
    });
  });

  describe('Given a packed root commit and a corrupt alternate', () => {
    describe('When show() runs on the commit', () => {
      it('Then the commit is served without reaching the alternate', async () => {
        // Arrange
        const ctx = await contextWithCorruptAlternate();
        const [id] = await packedIds(ctx, [
          { kind: 'base', type: 'commit', content: COMMIT_BYTES },
        ]);

        // Act
        const result = await show(ctx, id as string);

        // Assert
        expect(result.kind).toBe('commit');
      });
    });
  });
});
