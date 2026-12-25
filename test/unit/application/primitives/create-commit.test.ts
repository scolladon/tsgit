import { describe, expect, it, vi } from 'vitest';
import {
  createCommit,
  createCommitWithStoredHeaders,
} from '../../../../src/application/primitives/create-commit.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type {
  AuthorIdentity,
  Commit,
  ObjectId,
  Tree,
} from '../../../../src/domain/objects/index.js';
import { buildSeededContext } from './fixtures.js';

const AUTHOR: AuthorIdentity = {
  name: 'Alice',
  email: 'alice@example.com',
  timestamp: 1700000000,
  timezoneOffset: '+0000',
};

async function emptyTreeId(ctx: Awaited<ReturnType<typeof buildSeededContext>>): Promise<ObjectId> {
  const tree: Tree = { type: 'tree', entries: [], id: '' as ObjectId };
  return writeObject(ctx, tree);
}

describe('createCommit', () => {
  describe('Given valid input with empty parents (root commit)', () => {
    describe('When createCommit is called', () => {
      it('Then returns an ObjectId and readObject roundtrips', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'initial',
        });
        const read = await readObject(ctx, id);

        // Assert
        expect(read.type).toBe('commit');
        expect((read as Commit).data.message).toMatch(/^initial/);
      });
    });
  });

  describe('Given a parent that is not a well-formed object id', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT /parent is not a well-formed object id/', async () => {
        // Arrange — ObjectId is a branded string, so a bad upstream cast can
        // smuggle any string here; this is the last gate before serialisation.
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: ['not-an-oid' as ObjectId],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'msg',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/parent is not a well-formed object id/);
        }
      });
    });
  });

  describe('Given a parent that is undefined (a bad cast upstream)', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT instead of serialising a `parent undefined` header', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [undefined as unknown as ObjectId],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'msg',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/parent is not a well-formed object id/);
        }
      });
    });
  });

  describe('Given a 64-hex parent in a sha1 repository', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT: a foreign-width oid is an unresolvable link here', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: ['a'.repeat(64) as ObjectId],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'msg',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/parent is not a well-formed object id/);
        }
      });
    });
  });

  describe('Given a well-formed parent oid', () => {
    describe('When createCommit is called', () => {
      it('Then the parent passes validation and the commit is written', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const parent = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'root',
        });

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [parent],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'child',
        });
        const read = await readObject(ctx, id);

        // Assert
        expect((read as Commit).data.parents).toEqual([parent]);
      });
    });
  });

  describe('Given message containing NUL', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT /message contains NUL/', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'bad\0message',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/message contains NUL/);
        }
      });
    });
  });

  describe('Given message size just-under 16 MiB', () => {
    describe('When createCommit is called', () => {
      it('Then succeeds', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const msg = 'x'.repeat(16 * 1024 * 1024 - 1);

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: msg,
        });

        // Assert
        expect(id).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });

  describe('Given message size exactly 16 MiB (at cap)', () => {
    describe('When createCommit is called', () => {
      it('Then succeeds', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const msg = 'x'.repeat(16 * 1024 * 1024);

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: msg,
        });

        // Assert
        expect(id).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });

  describe('Given message size just-over 16 MiB', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT /message exceeds 16 MiB/', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const msg = 'x'.repeat(16 * 1024 * 1024 + 1);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: AUTHOR,
            committer: AUTHOR,
            message: msg,
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/exceeds 16 MiB/);
        }
      });
    });
  });

  describe('Given author.name containing newline', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_IDENTITY /forbidden control character/', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: { ...AUTHOR, name: 'Evil\nname' },
            committer: AUTHOR,
            message: 'm',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_IDENTITY');
          expect((error as TsgitError).message).toMatch(/forbidden control character/);
        }
      });
    });
  });

  describe('Given committer.email containing carriage return', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_IDENTITY', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: AUTHOR,
            committer: { ...AUTHOR, email: 'bad\r@a.com' },
            message: 'm',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_IDENTITY');
        }
      });
    });
  });

  describe('Given gpgSignature containing NUL', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT /gpgSignature/', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'm',
            gpgSignature: '-----BEGIN PGP-----\0BAD',
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/gpgSignature/);
        }
      });
    });
  });

  describe('Given a gpgSignature with a genuine PGP armor (blank line after BEGIN, trailing LF)', () => {
    describe('When createCommit is called', () => {
      it('Then it succeeds and the armor roundtrips verbatim on the commit object', async () => {
        // Arrange
        // A real armor block carries a blank line after -----BEGIN... and a
        // trailing LF — the gpgSignature guard only rejects NUL/CR, so this
        // must be accepted and stored byte-for-byte.
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const armor = '-----BEGIN PGP SIGNATURE-----\n\nZmFrZQ==\n-----END PGP SIGNATURE-----\n';

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'm',
          gpgSignature: armor,
        });

        // Assert
        const read = await readObject(ctx, id);
        if (read.type !== 'commit') {
          expect.unreachable();
          return;
        }
        expect(read.data.gpgSignature).toBe(armor);
      });
    });
  });

  describe('Given extraHeader value containing LF-LF', () => {
    describe('When createCommit is called', () => {
      it('Then throws INVALID_COMMIT /extraHeader/', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'm',
            extraHeaders: [{ key: 'mergetag', value: 'x\n\nforged' }],
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/extraHeader/);
        }
      });
    });
  });

  describe('Given an extraHeader whose key contains %s', () => {
    describe('When createCommit is called', () => {
      it.each([
        ['empty', ''],
        ['NUL', 'a\0b'],
        ['CR', 'a\rb'],
        ['LF', 'a\nb'],
        ['space', 'two words'],
        ['tab', 'a\tb'],
      ])('Then throws INVALID_COMMIT /extraHeader key/', async (_label, badKey) => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        try {
          await createCommit(ctx, {
            tree,
            parents: [],
            author: AUTHOR,
            committer: AUTHOR,
            message: 'm',
            extraHeaders: [{ key: badKey, value: 'safe' }],
          });
          // Assert
          expect.unreachable();
        } catch (error) {
          expect((error as TsgitError).data.code).toBe('INVALID_COMMIT');
          expect((error as TsgitError).message).toMatch(/extraHeader key/);
        }
      });
    });
  });

  describe('Given a clean extraHeader entry', () => {
    describe('When createCommit is called', () => {
      it('Then succeeds (kills `hasHeaderInjectionChars` ConditionalExpression true)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'm',
          extraHeaders: [{ key: 'mergetag', value: 'a clean value with no separator' }],
        });

        // Assert
        expect(id).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });

  describe('Given a commit with gpgSignature', () => {
    describe('When createCommit is called and readObject roundtrips', () => {
      it('Then the commit has the signature', async () => {
        // Arrange
        // Kills the ternary ConditionalExpression/EqualityOperator mutants around
        // `input.gpgSignature !== undefined ? { gpgSignature } : {}`: under `false`,
        // the signature would be dropped; under `true` it would appear with undefined.
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const sig = '-----BEGIN PGP-----\nfake-base64-sig\n-----END PGP-----';

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'signed',
          gpgSignature: sig,
        });
        const read = await readObject(ctx, id);

        // Assert
        if (read.type !== 'commit') expect.unreachable();
        expect(read.data.gpgSignature).toBe(sig);
      });
    });
  });

  describe('Given a commit with no gpgSignature', () => {
    describe('When createCommit is called and readObject roundtrips', () => {
      it('Then the data.gpgSignature key is absent', async () => {
        // Arrange
        // Kills the ternary `true` mutant: under `true`, the spread would include
        // `{ gpgSignature: undefined }` — the KEY would be present. `.toBeUndefined()`
        // cannot distinguish missing key vs. key-set-to-undefined; `'gpgSignature' in`
        // does.
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);

        // Act
        const id = await createCommit(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'unsigned',
        });
        const read = await readObject(ctx, id);

        // Assert
        if (read.type !== 'commit') expect.unreachable();
        expect('gpgSignature' in read.data).toBe(false);
      });
    });
  });
});

describe('createCommitWithStoredHeaders', () => {
  const MERGE_TAG = { key: 'mergetag', value: 'object abc\ntype commit\n\nbody\r\n-----BEGIN' };

  describe('Given a mergetag header holding a blank line and a CR', () => {
    describe('When the merge commit is written', () => {
      it('Then the commit carries the header verbatim', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const sut = createCommitWithStoredHeaders;

        // Act
        const id = await sut(
          ctx,
          { tree, parents: [], author: AUTHOR, committer: AUTHOR, message: 'm\n' },
          [MERGE_TAG],
        );

        // Assert
        const result = await readObject(ctx, id);
        expect(result.type === 'commit' && result.data.extraHeaders).toEqual([MERGE_TAG]);
      });
    });
  });

  describe('Given a message holding a NUL', () => {
    describe('When the merge commit is written', () => {
      it('Then the input is refused as createCommit refuses it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const sut = createCommitWithStoredHeaders;

        // Act
        const result = await sut(
          ctx,
          { tree, parents: [], author: AUTHOR, committer: AUTHOR, message: 'm\0' },
          [MERGE_TAG],
        ).catch((error: unknown) => (error as TsgitError).data);

        // Assert
        expect(result).toEqual({ code: 'INVALID_COMMIT', reason: 'message contains NUL' });
      });
    });
  });
});

describe('createCommitWithStoredHeaders, for text that is not UTF-8', () => {
  const RAW = '\uDCE9';
  const REPAIRED = '\u00E9';
  const textWith = (byte: string): ReadonlyArray<string> => [
    `n${byte}`,
    `a${byte}@x`,
    `c${byte}`,
    `b${byte}@x`,
    `m${byte}\n`,
    `h${byte}`,
  ];

  describe('Given an escape in each name, each mail, the message and a stored header value', () => {
    describe('When the commit is written', () => {
      it('Then every one of them is stored as its Latin-1 code point', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const [name, email, committerName, committerEmail, message, value] = textWith(
          RAW,
        ) as readonly [string, string, string, string, string, string];
        const sut = createCommitWithStoredHeaders;

        // Act
        const id = await sut(
          ctx,
          {
            tree,
            parents: [],
            author: { ...AUTHOR, name, email },
            committer: { ...AUTHOR, name: committerName, email: committerEmail },
            message,
          },
          [{ key: 'x-note', value }],
        );

        // Assert
        const result = (await readObject(ctx, id)) as Commit;
        expect([
          result.data.author.name,
          result.data.author.email,
          result.data.committer.name,
          result.data.committer.email,
          result.data.message,
          result.data.extraHeaders[0]?.value,
        ]).toEqual(textWith(REPAIRED));
      });
    });
  });

  describe('Given a non-character in the message', () => {
    describe('When the commit is written', () => {
      it('Then each of its bytes is stored as a Latin-1 code point', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const tree = await emptyTreeId(ctx);
        const sut = createCommit;

        // Act
        const id = await sut(ctx, {
          tree,
          parents: [],
          author: AUTHOR,
          committer: AUTHOR,
          message: 'm\uFFFE\n',
        });

        // Assert
        const result = (await readObject(ctx, id)) as Commit;
        expect(result.data.message).toBe('m\u00EF\u00BF\u00BE\n');
      });
    });
  });
});

describe('createCommit, warning about a repaired commit', () => {
  const WARNING = [
    'Warning: commit message did not conform to UTF-8.',
    'You may want to amend it after fixing the message, or set the config',
    'variable i18n.commitEncoding to the encoding your project uses.',
  ].join('\n');
  const inputOf = (tree: ObjectId, message: string) => ({
    tree,
    parents: [],
    author: { ...AUTHOR, name: message.trim() },
    committer: AUTHOR,
    message,
  });

  describe.each([
    { label: 'a commit repaired in two places', message: 'm\uDCE9\n', warnings: [[WARNING]] },
    { label: 'clean text', message: 'm\u00E9\n', warnings: [] },
  ])('Given $label and a logger', ({ message, warnings }) => {
    describe('When the commit is written', () => {
      it(`Then the logger is warned ${warnings.length} time(s)`, async () => {
        // Arrange
        const warn = vi.fn();
        const ctx = { ...(await buildSeededContext()), logger: { warn } };
        const tree = await emptyTreeId(ctx);
        const sut = createCommit;

        // Act
        await sut(ctx, inputOf(tree, message));

        // Assert
        expect(warn.mock.calls).toEqual(warnings);
      });
    });
  });

  describe.each([
    { label: 'no logger', logger: undefined },
    { label: 'a logger without a warn level', logger: {} },
  ])('Given text that needs repair and $label', ({ logger }) => {
    describe('When the commit is written', () => {
      it('Then it is written without a refusal', async () => {
        // Arrange
        const seeded = await buildSeededContext();
        const ctx = logger === undefined ? seeded : { ...seeded, logger };
        const tree = await emptyTreeId(ctx);
        const sut = createCommit;

        // Act
        const id = await sut(ctx, inputOf(tree, 'm\uDCE9\n'));

        // Assert
        const result = (await readObject(ctx, id)) as Commit;
        expect(result.data.message).toBe('m\u00E9\n');
      });
    });
  });
});
