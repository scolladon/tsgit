import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { shortlog } from '../../../../src/application/commands/shortlog.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { AuthorIdentity, ObjectId } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { seedRepo } from './fixtures.js';

const ident = (name: string, ts: number, email = `${name}@x`): AuthorIdentity => ({
  name,
  email,
  timestamp: ts,
  timezoneOffset: '+0000',
});

const makeCommit = async (
  ctx: Context,
  path: string,
  message: string,
  author: AuthorIdentity,
  committer?: AuthorIdentity,
): Promise<string> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, path);
  await add(ctx, [path]);
  const result =
    committer === undefined
      ? await commit(ctx, { message, author })
      : await commit(ctx, { message, author, committer });
  return result.id;
};

/** HEAD on a commit with an ISO-8859-1 header whose names, emails and message hold raw bytes. */
const seedLatin1Commit = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  const id = await writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904' as ObjectId,
      parents: [],
      author: ident('J\uDCE9', 1000, 'a\uDCE9@x'),
      committer: ident('K\uDCE8', 1000, 'c\uDCE8@x'),
      message: 'caf\uDCE9\n',
      extraHeaders: [{ key: 'encoding', value: 'ISO-8859-1' }],
    },
  });
  await seedRepo(ctx, { refs: { 'refs/heads/main': id } });
  return ctx;
};

describe('shortlog', () => {
  describe('Given a commit with an ISO-8859-1 encoding header', () => {
    describe('When shortlog groups it', () => {
      it.each([
        { by: 'author' as const, name: 'J\xE9', email: 'a\xE9@x' },
        { by: 'committer' as const, name: 'K\xE8', email: 'c\xE8@x' },
      ])(
        'Then the $by name, email and subject come back converted',
        async ({ by, name, email }) => {
          // Arrange
          const ctx = await seedLatin1Commit();
          const sut = shortlog;

          // Act
          const result = await sut(ctx, { by });

          // Assert
          expect(
            result.map((group) => ({
              name: group.name,
              commits: group.commits.map((c) => ({ email: c.email, subject: c.subject })),
            })),
          ).toEqual([{ name, commits: [{ email, subject: 'caf\xE9' }] }]);
        },
      );
    });
  });

  describe('Given commits by two authors, When shortlog runs with defaults', () => {
    it('Then groups are byte-sorted by name with oldest-first cleaned subjects', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await makeCommit(ctx, 'f1', 'b-old', ident('Bob', 1000));
      await makeCommit(ctx, 'f2', '[PATCH] a-mid', ident('Ann', 2000));
      await makeCommit(ctx, 'f3', 'b-new', ident('Bob', 3000));

      // Act
      const result = await shortlog(ctx);

      // Assert
      expect(result.map((g) => g.name)).toEqual(['Ann', 'Bob']);
      expect(result[0]?.commits.map((c) => c.subject)).toEqual(['a-mid']);
      expect(result[1]?.commits.map((c) => c.subject)).toEqual(['b-old', 'b-new']);
    });
  });

  describe('Given one author with two emails, When shortlog runs with defaults', () => {
    it('Then they merge into one name-group, each commit keeping its email', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await makeCommit(ctx, 'f1', 's1', ident('Ann', 1000, 'ann@first'));
      await makeCommit(ctx, 'f2', 's2', ident('Ann', 2000, 'ann@second'));

      // Act
      const result = await shortlog(ctx);

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0]?.commits.map((c) => c.email)).toEqual(['ann@first', 'ann@second']);
    });
  });

  describe('Given an author distinct from the committer, When shortlog groups by committer', () => {
    it('Then the committer identity keys the group', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await makeCommit(ctx, 'f1', 'm', ident('TheAuthor', 1000), ident('TheCommitter', 1000));

      // Act
      const byAuthor = await shortlog(ctx);
      const byCommitter = await shortlog(ctx, { by: 'committer' });

      // Assert
      expect(byAuthor.map((g) => g.name)).toEqual(['TheAuthor']);
      expect(byCommitter.map((g) => g.name)).toEqual(['TheCommitter']);
    });
  });

  describe('Given a linear history, When shortlog excludes the first commit', () => {
    it('Then only commits outside the excluded range are summarised', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      const first = await makeCommit(ctx, 'f1', 'one', ident('Ann', 1000));
      await makeCommit(ctx, 'f2', 'two', ident('Ann', 2000));

      // Act
      const result = await shortlog(ctx, { excluding: [first] });

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0]?.commits.map((c) => c.subject)).toEqual(['two']);
    });
  });

  describe('Given a history, When shortlog starts from an explicit rev', () => {
    it('Then only commits reachable from that rev are summarised', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await makeCommit(ctx, 'f1', 'one', ident('Ann', 1000));
      const second = await makeCommit(ctx, 'f2', 'two', ident('Ann', 2000));
      await makeCommit(ctx, 'f3', 'three', ident('Ann', 3000));

      // Act
      const result = await shortlog(ctx, { rev: second });

      // Assert
      expect(result[0]?.commits.map((c) => c.subject)).toEqual(['one', 'two']);
    });
  });

  describe('Given an unborn branch, When shortlog runs', () => {
    it('Then it throws OBJECT_NOT_FOUND', async () => {
      // Arrange — seed a commit so the ref exists, then wipe it to simulate the
      // unborn-branch state (HEAD points at a ref that no longer resolves).
      const ctx = createMemoryContext();
      await init(ctx);
      await makeCommit(ctx, 'f1', 'one', ident('Ann', 1000));
      await ctx.fs.rm(`${ctx.layout.gitDir}/refs/heads/main`);

      // Act
      let caught: unknown;
      try {
        await shortlog(ctx);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { data?: { code?: string } }).data?.code).toBe('OBJECT_NOT_FOUND');
    });
  });

  describe('Given an unresolvable rev, When shortlog runs', () => {
    it('Then it throws OBJECT_NOT_FOUND', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await makeCommit(ctx, 'f1', 'one', ident('Ann', 1000));

      // Act
      let caught: unknown;
      try {
        await shortlog(ctx, { rev: 'no-such-rev' });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { data?: { code?: string } }).data?.code).toBe('OBJECT_NOT_FOUND');
    });
  });
});
