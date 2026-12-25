import fc from 'fast-check';
import { describe, it } from 'vitest';

import type { CommitData, ExtraHeader } from '../../../../src/domain/objects/commit.js';
import { commitText } from '../../../../src/domain/objects/commit-text.js';
import { decodeEscapingInvalid } from '../../../../src/domain/objects/encoding.js';
import { EMPTY_TREE_OID } from '../../../../src/domain/objects/object-id.js';
import { arbAuthorIdentity, arbExtraHeader } from './arbitraries.js';

const arbEscapedText = (): fc.Arbitrary<string> =>
  fc.uint8Array({ maxLength: 24 }).map(decodeEscapingInvalid);

const arbLabel = (): fc.Arbitrary<string> =>
  fc.oneof(
    fc.string({ unit: 'binary', maxLength: 16 }),
    fc.constantFrom('ISO-8859-1', 'Shift_JIS', 'EUC-KR', 'GB18030', 'UTF-16', 'UTF-8', 'us-ascii'),
  );

const arbOtherHeaders = (): fc.Arbitrary<ReadonlyArray<ExtraHeader>> =>
  fc.array(
    arbExtraHeader().filter(({ key }) => key !== 'encoding'),
    { maxLength: 3 },
  );

const arbCommitData = (): fc.Arbitrary<CommitData> =>
  fc.record({
    tree: fc.constant(EMPTY_TREE_OID),
    parents: fc.constant([]),
    author: arbAuthorIdentity(),
    committer: arbAuthorIdentity(),
    message: arbEscapedText(),
    extraHeaders: arbOtherHeaders(),
  });

describe('commitText properties', () => {
  describe('Given any encoding label and any message bytes', () => {
    describe('When reading the commit text', () => {
      it('Then it never throws', () => {
        // Arrange
        const sut = commitText;
        const property = fc.property(arbCommitData(), arbLabel(), (data, label) => {
          sut({
            ...data,
            extraHeaders: [{ key: 'encoding', value: label }, ...data.extraHeaders],
          });
        });

        // Act & Assert
        fc.assert(property, { numRuns: 100 });
      });
    });
  });

  describe('Given a commit without an encoding header', () => {
    describe('When reading the commit text', () => {
      it('Then it is the input text', () => {
        // Arrange
        const sut = commitText;
        const property = fc.property(arbCommitData(), (data) => {
          const result = sut(data);
          return (
            result.author === data.author &&
            result.committer === data.committer &&
            result.message === data.message
          );
        });

        // Act & Assert
        fc.assert(property, { numRuns: 100 });
      });
    });
  });
});
