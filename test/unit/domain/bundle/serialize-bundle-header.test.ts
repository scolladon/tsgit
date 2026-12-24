import { describe, expect, it } from 'vitest';

import { serializeBundleHeader } from '../../../../src/domain/bundle/serialize-bundle-header.js';
import type { BundlePrerequisite, BundleRef } from '../../../../src/domain/bundle/types.js';
import { ObjectId, RefName } from '../../../../src/domain/objects/object-id.js';

const OID_A = ObjectId.from('a'.repeat(40));
const OID_B = ObjectId.from('b'.repeat(40));
const OID_C = ObjectId.from('c'.repeat(40));
const OID_D = ObjectId.from('d'.repeat(40));
const OID_SHA256_A = ObjectId.from('a'.repeat(64));

const REF_MAIN = RefName.from('refs/heads/main');
const REF_FEATURE = RefName.from('refs/heads/feature');
const REF_HEAD = RefName.from('HEAD');

describe('serializeBundleHeader', () => {
  describe('Given no prerequisites and one ref, When serialized', () => {
    it('Then emits magic, ref line and blank line', () => {
      // Arrange
      const refs: ReadonlyArray<BundleRef> = [{ oid: OID_B, name: REF_MAIN }];

      // Act
      const result = serializeBundleHeader({
        version: 2,
        hashAlgorithm: 'sha1',
        prerequisites: [],
        refs,
      });

      // Assert
      const expected = new TextEncoder().encode(`# v2 git bundle\n${OID_B} refs/heads/main\n\n`);
      expect(result).toEqual(expected);
    });
  });

  describe('Given prerequisites in reverse oid order, When serialized', () => {
    it('Then prerequisite lines are sorted by oid ascending', () => {
      // Arrange
      const prerequisites: ReadonlyArray<BundlePrerequisite> = [
        { oid: OID_C, comment: 'third commit' },
        { oid: OID_A, comment: 'first commit' },
      ];
      const refs: ReadonlyArray<BundleRef> = [{ oid: OID_D, name: REF_MAIN }];

      // Act
      const result = serializeBundleHeader({
        version: 2,
        hashAlgorithm: 'sha1',
        prerequisites,
        refs,
      });

      // Assert
      const expected = new TextEncoder().encode(
        [
          '# v2 git bundle',
          `-${OID_A} first commit`,
          `-${OID_C} third commit`,
          `${OID_D} refs/heads/main`,
          '',
          '',
        ].join('\n'),
      );
      expect(result).toEqual(expected);
    });
  });

  describe('Given multiple refs, When serialized', () => {
    it('Then ref lines preserve input order without sorting', () => {
      // Arrange
      const refs: ReadonlyArray<BundleRef> = [
        { oid: OID_B, name: REF_MAIN },
        { oid: OID_A, name: REF_FEATURE },
      ];

      // Act
      const result = serializeBundleHeader({
        version: 2,
        hashAlgorithm: 'sha1',
        prerequisites: [],
        refs,
      });

      // Assert
      const text = new TextDecoder().decode(result);
      const lines = text.split('\n');
      expect(lines[0]).toBe('# v2 git bundle');
      expect(lines[1]).toBe(`${OID_B} refs/heads/main`);
      expect(lines[2]).toBe(`${OID_A} refs/heads/feature`);
      expect(lines[3]).toBe('');
      expect(lines[4]).toBe('');
    });
  });

  describe('Given a HEAD ref, When serialized', () => {
    it('Then HEAD is emitted as a ref line', () => {
      // Arrange
      const refs: ReadonlyArray<BundleRef> = [{ oid: OID_B, name: REF_HEAD }];

      // Act
      const result = serializeBundleHeader({
        version: 2,
        hashAlgorithm: 'sha1',
        prerequisites: [],
        refs,
      });

      // Assert
      const text = new TextDecoder().decode(result);
      expect(text).toContain(`${OID_B} HEAD\n`);
    });
  });

  describe('Given a full header (prerequisites + refs), When serialized', () => {
    it('Then bytes match the exact expected format: magic, sorted prereqs, refs, blank', () => {
      // Arrange
      const prerequisites: ReadonlyArray<BundlePrerequisite> = [
        { oid: OID_B, comment: 'second' },
        { oid: OID_A, comment: 'first' },
      ];
      const refs: ReadonlyArray<BundleRef> = [
        { oid: OID_C, name: REF_MAIN },
        { oid: OID_D, name: REF_HEAD },
      ];

      // Act
      const result = serializeBundleHeader({
        version: 2,
        hashAlgorithm: 'sha1',
        prerequisites,
        refs,
      });

      // Assert
      const text = new TextDecoder().decode(result);
      expect(text).toBe(
        `# v2 git bundle\n-${OID_A} first\n-${OID_B} second\n${OID_C} refs/heads/main\n${OID_D} HEAD\n\n`,
      );
    });
  });

  describe('Given version 3 with algorithm sha256, When serialized', () => {
    it('Then emits the v3 magic and the object-format=sha256 capability before the ref line', () => {
      // Arrange
      const refs: ReadonlyArray<BundleRef> = [{ oid: OID_SHA256_A, name: REF_MAIN }];

      // Act
      const result = serializeBundleHeader({
        version: 3,
        hashAlgorithm: 'sha256',
        prerequisites: [],
        refs,
      });

      // Assert
      const expected = new TextEncoder().encode(
        `# v3 git bundle\n@object-format=sha256\n${OID_SHA256_A} refs/heads/main\n\n`,
      );
      expect(result).toEqual(expected);
    });
  });

  describe('Given version 3 with algorithm sha1, When serialized', () => {
    it('Then emits the v3 magic and the object-format=sha1 capability before the ref line', () => {
      // Arrange
      const refs: ReadonlyArray<BundleRef> = [{ oid: OID_A, name: REF_MAIN }];

      // Act
      const result = serializeBundleHeader({
        version: 3,
        hashAlgorithm: 'sha1',
        prerequisites: [],
        refs,
      });

      // Assert
      const expected = new TextEncoder().encode(
        `# v3 git bundle\n@object-format=sha1\n${OID_A} refs/heads/main\n\n`,
      );
      expect(result).toEqual(expected);
    });
  });

  describe('Given a prerequisite comment holding an escape', () => {
    describe('When serialized', () => {
      it('Then the header holds the byte the escape stands for', () => {
        // Arrange
        const sut = serializeBundleHeader;

        // Act
        const result = sut({
          version: 2,
          hashAlgorithm: 'sha1',
          prerequisites: [{ oid: OID_A, comment: 'caf\uDCE9' }],
          refs: [],
        });

        // Assert
        const expected = Buffer.from(`# v2 git bundle\n-${OID_A} caf\xE9\n\n`, 'latin1');
        expect(Buffer.compare(result, expected)).toBe(0);
      });
    });
  });
});
