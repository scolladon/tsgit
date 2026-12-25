import { describe, expect, it } from 'vitest';

import type { AuthorIdentity } from '../../../../src/domain/objects/author-identity.js';
import type { CommitData, ExtraHeader } from '../../../../src/domain/objects/commit.js';
import {
  commitText,
  commitTextReader,
  repairedCommitData,
} from '../../../../src/domain/objects/commit-text.js';
import { EMPTY_TREE_OID } from '../../../../src/domain/objects/object-id.js';

/** `E9` is a Latin-1 e with an acute accent: never UTF-8 on its own. */
const LATIN1_BYTE = '\uDCE9';
const LATIN1_TEXT = '\xE9';
/** `82 A0` is one Shift_JIS character; `82` alone is a truncated one. */
const SHIFT_JIS_PAIR = '\uDC82\uDCA0';
const SHIFT_JIS_TEXT = '\u3042';
const TRUNCATED = '\uDC82';

const identity = (name: string, email: string): AuthorIdentity => ({
  name,
  email,
  timestamp: 1_700_000_000,
  timezoneOffset: '+0100',
});

const encodingHeader = (label: string): ExtraHeader => ({ key: 'encoding', value: label });

const commitData = (overrides: Partial<CommitData>): CommitData => ({
  tree: EMPTY_TREE_OID,
  parents: [],
  author: identity('A', 'a@example.com'),
  committer: identity('C', 'c@example.com'),
  message: 'subject\n',
  extraHeaders: [],
  ...overrides,
});

const latin1Commit = (extraHeaders: ReadonlyArray<ExtraHeader>): CommitData =>
  commitData({
    author: identity(`A ${LATIN1_BYTE}`, `a.${LATIN1_BYTE}@example.com`),
    committer: identity(`C ${LATIN1_BYTE}`, `c.${LATIN1_BYTE}@example.com`),
    message: `subject ${LATIN1_BYTE}\n`,
    extraHeaders,
  });

interface ShiftJisFields {
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly committerName?: string;
  readonly committerEmail?: string;
  readonly message?: string;
  readonly gpgSignature?: string;
  readonly headerKey?: string;
  readonly headerValue?: string;
}

const shiftJisCommit = (fields: ShiftJisFields): CommitData =>
  commitData({
    author: identity(
      fields.authorName ?? SHIFT_JIS_PAIR,
      fields.authorEmail ?? `${SHIFT_JIS_PAIR}@example.com`,
    ),
    committer: identity(
      fields.committerName ?? SHIFT_JIS_PAIR,
      fields.committerEmail ?? `${SHIFT_JIS_PAIR}@example.com`,
    ),
    message: fields.message ?? `${SHIFT_JIS_PAIR}\n`,
    gpgSignature: fields.gpgSignature ?? SHIFT_JIS_PAIR,
    extraHeaders: [
      encodingHeader('Shift_JIS'),
      { key: fields.headerKey ?? 'note', value: fields.headerValue ?? SHIFT_JIS_PAIR },
    ],
  });

describe('commitText', () => {
  describe('Given a commit whose encoding header converts every byte', () => {
    describe('When reading its text', () => {
      it('Then names, mails and message are converted', () => {
        // Arrange
        const sut = commitText;
        const data = latin1Commit([encodingHeader('ISO-8859-1')]);

        // Act
        const result = sut(data);

        // Assert
        expect(result).toStrictEqual({
          author: identity(`A ${LATIN1_TEXT}`, `a.${LATIN1_TEXT}@example.com`),
          committer: identity(`C ${LATIN1_TEXT}`, `c.${LATIN1_TEXT}@example.com`),
          message: `subject ${LATIN1_TEXT}\n`,
        });
      });
    });
  });

  describe('Given every field holds convertible Shift_JIS', () => {
    describe('When reading its text', () => {
      it('Then it is converted', () => {
        // Arrange
        const sut = commitText;
        const data = shiftJisCommit({});

        // Act
        const result = sut(data);

        // Assert
        expect(result).toStrictEqual({
          author: identity(SHIFT_JIS_TEXT, `${SHIFT_JIS_TEXT}@example.com`),
          committer: identity(SHIFT_JIS_TEXT, `${SHIFT_JIS_TEXT}@example.com`),
          message: `${SHIFT_JIS_TEXT}\n`,
        });
      });
    });
  });

  describe('Given one field holds a byte the charset refuses', () => {
    describe('When reading its text', () => {
      it.each<{ readonly field: string; readonly fields: ShiftJisFields }>([
        { field: 'the author name', fields: { authorName: TRUNCATED } },
        { field: 'the author mail', fields: { authorEmail: TRUNCATED } },
        { field: 'the committer name', fields: { committerName: TRUNCATED } },
        { field: 'the committer mail', fields: { committerEmail: TRUNCATED } },
        { field: 'the message', fields: { message: TRUNCATED } },
        { field: 'the signature', fields: { gpgSignature: TRUNCATED } },
        { field: 'a header key', fields: { headerKey: TRUNCATED } },
        { field: 'a header value', fields: { headerValue: TRUNCATED } },
      ])('Then a bad byte in $field leaves the whole commit raw', ({ fields }) => {
        // Arrange
        const sut = commitText;
        const data = shiftJisCommit(fields);

        // Act
        const result = sut(data);

        // Assert
        expect(result.author).toBe(data.author);
        expect(result.committer).toBe(data.committer);
        expect(result.message).toBe(data.message);
      });
    });
  });

  describe('Given two encoding headers', () => {
    describe('When reading its text', () => {
      it('Then the first one counts', () => {
        // Arrange
        const sut = commitText;
        const data = latin1Commit([encodingHeader('ISO-8859-1'), encodingHeader('KOI8-R')]);

        // Act
        const result = sut(data);

        // Assert
        expect(result.message).toBe(`subject ${LATIN1_TEXT}\n`);
      });
    });
  });

  describe('Given another header before the encoding header', () => {
    describe('When reading its text', () => {
      it('Then the encoding header still converts the commit', () => {
        // Arrange
        const sut = commitText;
        const data = latin1Commit([{ key: 'note', value: 'kept' }, encodingHeader('ISO-8859-1')]);

        // Act
        const result = sut(data);

        // Assert
        expect(result.message).toBe(`subject ${LATIN1_TEXT}\n`);
      });
    });
  });

  describe('Given no conversion applies', () => {
    describe('When reading its text', () => {
      it.each([
        { label: 'no encoding header', headers: [] },
        { label: 'a label with spaces around it', headers: [encodingHeader(' ISO-8859-1 ')] },
        { label: 'a UTF-8 label', headers: [encodingHeader('UTF-8')] },
        {
          label: 'an unknown first label before a known one',
          headers: [encodingHeader('nope'), encodingHeader('ISO-8859-1')],
        },
      ])('Then $label returns the fields as they are', ({ headers }) => {
        // Arrange
        const sut = commitText;
        const data = latin1Commit(headers);

        // Act
        const result = sut(data);

        // Assert
        expect(result.author).toBe(data.author);
        expect(result.committer).toBe(data.committer);
        expect(result.message).toBe(data.message);
      });
    });
  });

  describe('Given a whole commit', () => {
    describe('When reading its text', () => {
      it.each([
        { label: 'converted', headers: [encodingHeader('ISO-8859-1')] },
        { label: 'raw', headers: [] },
      ])('Then only the three text fields come back, $label', ({ headers }) => {
        // Arrange
        const sut = commitText;
        const data = latin1Commit(headers);

        // Act
        const result = sut(data);

        // Assert
        expect(Object.keys(result)).toStrictEqual(['author', 'committer', 'message']);
      });
    });
  });
});

describe('commitTextReader', () => {
  describe('Given a commit that converts', () => {
    describe('When reading later bytes the charset accepts', () => {
      it('Then they are converted', () => {
        // Arrange
        const sut = commitTextReader;
        const commit = shiftJisCommit({});

        // Act
        const result = sut(commit)(Uint8Array.of(0x82, 0xa0));

        // Assert
        expect(result).toBe(SHIFT_JIS_TEXT);
      });
    });

    describe('When reading later bytes the charset refuses', () => {
      it('Then they come back as escapes', () => {
        // Arrange
        const sut = commitTextReader;
        const commit = shiftJisCommit({});

        // Act
        const result = sut(commit)(Uint8Array.of(0x82));

        // Assert
        expect(result).toBe(TRUNCATED);
      });
    });
  });

  describe('Given a commit that stays raw', () => {
    describe('When reading bytes its charset would accept', () => {
      it('Then they come back as escapes', () => {
        // Arrange
        const sut = commitTextReader;
        const commit = shiftJisCommit({ message: TRUNCATED });

        // Act
        const result = sut(commit)(Uint8Array.of(0x82, 0xa0));

        // Assert
        expect(result).toBe(SHIFT_JIS_PAIR);
      });
    });
  });
});

describe('repairedCommitData', () => {
  describe('Given one field holds a byte that is not UTF-8', () => {
    describe('When repairing the commit', () => {
      it.each<{
        readonly field: string;
        readonly dirty: Partial<CommitData>;
        readonly repaired: Partial<CommitData>;
      }>([
        {
          field: 'the author name',
          dirty: { author: identity(LATIN1_BYTE, 'a@example.com') },
          repaired: { author: identity(LATIN1_TEXT, 'a@example.com') },
        },
        {
          field: 'the author mail',
          dirty: { author: identity('A', LATIN1_BYTE) },
          repaired: { author: identity('A', LATIN1_TEXT) },
        },
        {
          field: 'the committer name',
          dirty: { committer: identity(LATIN1_BYTE, 'c@example.com') },
          repaired: { committer: identity(LATIN1_TEXT, 'c@example.com') },
        },
        {
          field: 'the committer mail',
          dirty: { committer: identity('C', LATIN1_BYTE) },
          repaired: { committer: identity('C', LATIN1_TEXT) },
        },
        {
          field: 'the message',
          dirty: { message: LATIN1_BYTE },
          repaired: { message: LATIN1_TEXT },
        },
        {
          field: 'a header value',
          dirty: { extraHeaders: [{ key: 'note', value: LATIN1_BYTE }] },
          repaired: { extraHeaders: [{ key: 'note', value: LATIN1_TEXT }] },
        },
      ])('Then $field is repaired and the rest kept', ({ dirty, repaired }) => {
        // Arrange
        const sut = repairedCommitData;
        const data = commitData(dirty);

        // Act
        const result = sut(data);

        // Assert
        expect(result).toStrictEqual(commitData(repaired));
      });
    });
  });

  describe('Given a header key and a signature that are not UTF-8', () => {
    describe('When repairing the commit', () => {
      it('Then the key is repaired and the signature is left alone', () => {
        // Arrange
        const sut = repairedCommitData;
        const data = commitData({
          gpgSignature: LATIN1_BYTE,
          extraHeaders: [{ key: LATIN1_BYTE, value: 'v' }],
        });

        // Act
        const result = sut(data);

        // Assert
        expect(result.gpgSignature).toBe(LATIN1_BYTE);
        expect(result.extraHeaders).toStrictEqual([{ key: LATIN1_TEXT, value: 'v' }]);
      });
    });
  });

  describe('Given a commit with nothing to repair', () => {
    describe('When repairing it', () => {
      it.each<{ readonly label: string; readonly data: CommitData }>([
        { label: 'plain text', data: commitData({}) },
        {
          label: 'a header and a signature that is not UTF-8',
          data: commitData({
            gpgSignature: LATIN1_BYTE,
            extraHeaders: [{ key: 'note', value: 'v' }],
          }),
        },
      ])('Then the same data comes back for $label', ({ data }) => {
        // Arrange
        const sut = repairedCommitData;

        // Act
        const result = sut(data);

        // Assert
        expect(result).toBe(data);
      });
    });
  });
});
