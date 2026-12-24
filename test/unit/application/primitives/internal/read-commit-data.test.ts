import { describe, expect, it } from 'vitest';
import { readCommitData } from '../../../../../src/application/primitives/internal/read-commit-data.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import type { CommitData } from '../../../../../src/domain/objects/commit.js';
import type { ExtraHeader, ObjectId } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { buildSeededContext } from '../fixtures.js';

const TREE = 'a'.repeat(40) as ObjectId;
const PARENT = 'b'.repeat(40) as ObjectId;
const LATIN1_HEADERS: ReadonlyArray<ExtraHeader> = [{ key: 'encoding', value: 'ISO-8859-1' }];

/** The bytes `caf e9`, `J e9` and `a e9 @x`, as tsgit holds bytes that are not UTF-8. */
const person = { name: 'J\uDCE9', email: 'a\uDCE9@x', timestamp: 0, timezoneOffset: '+0000' };

const seedCommit = (ctx: Context, extraHeaders: ReadonlyArray<ExtraHeader>): Promise<ObjectId> => {
  const data: CommitData = {
    tree: TREE,
    parents: [PARENT],
    author: person,
    committer: person,
    message: 'caf\uDCE9\n',
    extraHeaders,
  };
  return writeObject(ctx, { type: 'commit', id: '' as ObjectId, data });
};

const converted = { ...person, name: 'J\u00E9', email: 'a\u00E9@x' };

describe('readCommitData', () => {
  describe('Given a commit with an ISO-8859-1 encoding header', () => {
    describe('When it is read', () => {
      it('Then the names, mails and message are converted and the headers kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await seedCommit(ctx, LATIN1_HEADERS);
        const sut = readCommitData;

        // Act
        const result = await sut(ctx, id);

        // Assert
        expect(result).toEqual({
          tree: TREE,
          parents: [PARENT],
          author: converted,
          committer: converted,
          message: 'caf\u00E9\n',
          extraHeaders: LATIN1_HEADERS,
        });
      });
    });
  });

  describe('Given a commit with no encoding header', () => {
    describe('When it is read', () => {
      it('Then the bytes that are not UTF-8 stay escaped', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await seedCommit(ctx, []);
        const sut = readCommitData;

        // Act
        const result = await sut(ctx, id);

        // Assert
        expect(result.author).toEqual(person);
        expect(result.committer).toEqual(person);
        expect(result.message).toBe('caf\uDCE9\n');
      });
    });
  });

  describe('Given a shallow boundary with an ISO-8859-1 encoding header', () => {
    describe('When it is read', () => {
      it('Then it has no parents and converted text', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await seedCommit(ctx, LATIN1_HEADERS);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${id}\n`);
        const sut = readCommitData;

        // Act
        const result = await sut(ctx, id);

        // Assert
        expect(result.parents).toEqual([]);
        expect(result.message).toBe('caf\u00E9\n');
      });
    });
  });

  describe('Given the id of a blob', () => {
    describe('When it is read as a commit', () => {
      it('Then it is refused as an unexpected object type', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new Uint8Array([0x61]),
        });
        const sut = readCommitData;

        // Act
        const result = await sut(ctx, id).catch((error: unknown) => error);

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect((result as TsgitError).data).toEqual({
          code: 'UNEXPECTED_OBJECT_TYPE',
          expected: 'commit',
          actual: 'blob',
          id,
        });
      });
    });
  });
});
