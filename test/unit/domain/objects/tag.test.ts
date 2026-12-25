import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { encode } from '../../../../src/domain/objects/encoding.js';
import { TsgitError } from '../../../../src/domain/objects/error.js';
import { ObjectId } from '../../../../src/domain/objects/object-id.js';
import type { Tag } from '../../../../src/domain/objects/tag.js';
import {
  parseTagContent,
  serializeTagContent,
  signedTagPayload,
} from '../../../../src/domain/objects/tag.js';
import { arbObjectId } from './arbitraries.js';

const DUMMY_ID = ObjectId.from('a'.repeat(40));
const OBJ_ID = ObjectId.from('b'.repeat(40));

function tagText(lines: string[]): Uint8Array {
  return encode(lines.join('\n'));
}

describe('tag', () => {
  describe('parseTagContent', () => {
    describe('Given a complete tag', () => {
      describe('When parsing', () => {
        it('Then object, objectType, tagName, tagger, message are correct and extraHeaders is empty array', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0.0',
            'tagger Alice <alice@test.com> 1000 +0000',
            '',
            'Release v1.0.0',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.object).toBe('b'.repeat(40));
          expect(result.data.objectType).toBe('commit');
          expect(result.data.tagName).toBe('v1.0.0');
          expect(result.data.tagger?.name).toBe('Alice');
          expect(result.data.message).toBe('Release v1.0.0');
          expect(result.data.extraHeaders).toEqual([]);
        });
      });
    });

    describe('Given a tag without tagger field', () => {
      describe('When parsing', () => {
        it('Then tagger is undefined', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v0.1',
            '',
            'Old tag',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.tagger).toBeUndefined();
        });
      });
    });

    describe('Given a tag with non-tagger header after tag line', () => {
      describe('When parsing', () => {
        it('Then tagger is undefined and header is in extraHeaders', () => {
          // Arrange — 'custom-key value' should NOT be parsed as tagger
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'custom-key value',
            '',
            'msg',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.tagger).toBeUndefined();
          expect(result.data.extraHeaders).toEqual([{ key: 'custom-key', value: 'value' }]);
        });
      });
    });

    describe('Given a tag with a gpgsig-keyed header line (legacy header position, not body-appended)', () => {
      describe('When parsing', () => {
        it('Then it is captured as an ordinary extra header and gpgSignature stays undefined', () => {
          // Arrange — tags carry no gpgsig header: a stray one is just data
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'tagger A <a@a.com> 0 +0000',
            'gpgsig -----BEGIN PGP SIGNATURE-----',
            ' sig-data',
            ' -----END PGP SIGNATURE-----',
            '',
            'signed tag',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.gpgSignature).toBeUndefined();
          expect(result.data.extraHeaders).toEqual([
            {
              key: 'gpgsig',
              value: '-----BEGIN PGP SIGNATURE-----\nsig-data\n-----END PGP SIGNATURE-----',
            },
          ]);
        });
      });
    });

    describe('Given a tag with extra headers (continuation lines)', () => {
      describe('When parsing', () => {
        it('Then extraHeaders preserves them', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'tagger A <a@a.com> 0 +0000',
            'custom header-value',
            ' continuation',
            '',
            'msg',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.extraHeaders).toEqual([
            { key: 'custom', value: 'header-value\ncontinuation' },
          ]);
        });
      });
    });

    describe('Given a tag pointing to another object type', () => {
      describe('When parsing', () => {
        it.each([
          { type: 'tag', tagName: 'nested', message: 'nested tag' },
          { type: 'blob', tagName: 'blob-tag', message: 'blob tag' },
          { type: 'tree', tagName: 'tree-tag', message: 'tree tag' },
        ])("Then objectType is '$type'", ({ type, tagName, message }) => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            `type ${type}`,
            `tag ${tagName}`,
            'tagger A <a@a.com> 0 +0000',
            '',
            message,
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.objectType).toBe(type);
        });
      });
    });

    describe('Given a tag with no blank line (no message)', () => {
      describe('When parsing', () => {
        it('Then message is empty and headers are parsed', () => {
          // Arrange — no \n\n so the entire text is treated as headers
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'tagger A <a@a.com> 0 +0000',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.message).toBe('');
          expect(result.data.tagName).toBe('v1.0');
        });
      });
    });

    describe('Given a tag with extra header without value (no space)', () => {
      describe('When parsing', () => {
        it('Then key is extracted with empty value', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'tagger A <a@a.com> 0 +0000',
            'keyonly',
            '',
            'msg',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.extraHeaders).toEqual([{ key: 'keyonly', value: '' }]);
        });
      });
    });

    // Each row isolates one distinct parseTagContent validation guard. The
    // 'first line must be object' / 'second line must be type' rows each have
    // 2 routes (missing entirely vs empty content) to the same single guard.
    describe('Given content that fails a parseTagContent validation guard', () => {
      describe('When parsing', () => {
        it.each([
          {
            lines: [`object ${'b'.repeat(40)}`, 'type invalid', 'tag v1.0', '', 'msg'],
            reason: 'invalid object type: invalid',
            label: 'an invalid objectType',
          },
          {
            lines: ['type commit', 'tag v1.0', '', 'msg'],
            reason: 'first line must be object',
            label: 'a missing object field',
          },
          { lines: [], reason: 'first line must be object', label: 'empty content' },
          {
            lines: [`object ${'b'.repeat(40)}`, 'tag v1.0', '', 'msg'],
            reason: 'second line must be type',
            label: 'a missing type field',
          },
          {
            lines: [`object ${'b'.repeat(40)}`],
            reason: 'second line must be type',
            label: 'only the object line',
          },
          {
            lines: [`object ${'b'.repeat(40)}`, 'type commit'],
            reason: 'third line must be tag name',
            label: 'object and type but no tag line',
          },
          {
            lines: [`object ${'b'.repeat(40)}`, 'type commit', 'tag ', '', 'msg'],
            reason: 'invalid tag name: ',
            label: 'an empty tag name',
          },
          {
            lines: [
              `object ${'b'.repeat(40)}`,
              'type commit',
              'tag v1.0',
              ' orphan continuation',
              '',
              'msg',
            ],
            reason: 'unexpected continuation line without preceding header',
            label: 'an orphan continuation line (no preceding header)',
          },
        ])('Then throws INVALID_TAG for $label', ({ lines, reason }) => {
          // Arrange
          const content = tagText(lines);

          // Act + Assert
          expect(() => parseTagContent(DUMMY_ID, content)).toThrow(
            expect.objectContaining({
              data: expect.objectContaining({
                code: 'INVALID_TAG',
                reason,
              }),
            }),
          );
        });
      });
    });

    // 'no tag line at all' trips `lines.length < 3`; 'third line wrong' trips
    // `!lines[2].startsWith('tag ')` — the other side of the same OR guard.
    describe('Given content missing a valid tag-name line', () => {
      describe('When parsing', () => {
        it.each([
          {
            lines: [`object ${'b'.repeat(40)}`, 'type commit', '', 'msg'],
            label: 'the tag name field is missing entirely',
          },
          {
            lines: [`object ${'b'.repeat(40)}`, 'type commit', 'notatag v1.0', '', 'msg'],
            label: 'the third line does not start with "tag "',
          },
        ])(
          'Then throws INVALID_TAG with third line must be tag name reason when $label',
          ({ lines }) => {
            // Arrange
            const content = tagText(lines);

            // Act
            let result: unknown;
            try {
              parseTagContent(DUMMY_ID, content);
            } catch (e) {
              result = e;
            }

            // Assert
            expect(result).toBeInstanceOf(TsgitError);
            expect((result as TsgitError).data).toEqual({
              code: 'INVALID_TAG',
              reason: 'third line must be tag name',
            });
          },
        );
      });
    });

    describe('Given tag with null byte in tag name', () => {
      describe('When parsing', () => {
        it('Then throws INVALID_TAG with invalid tag name reason', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1\0.0',
            '',
            'msg',
          ]);

          // Act + Assert
          expect(() => parseTagContent(DUMMY_ID, content)).toThrow(
            expect.objectContaining({
              data: expect.objectContaining({
                code: 'INVALID_TAG',
              }),
            }),
          );
        });
      });
    });

    describe('Given a tag with two gpgsig-keyed header lines', () => {
      describe('When parsing', () => {
        it('Then both are kept as separate extra headers — tags apply no special-case dedup for gpgsig', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'tagger A <a@a.com> 0 +0000',
            'gpgsig first-sig',
            'gpgsig second-sig',
            '',
            'msg',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.extraHeaders).toEqual([
            { key: 'gpgsig', value: 'first-sig' },
            { key: 'gpgsig', value: 'second-sig' },
          ]);
        });
      });
    });

    describe('Given a tag message starting with a byte-order mark (U+FEFF)', () => {
      describe('When parsing', () => {
        it('Then the BOM is preserved in the message, byte-for-byte', () => {
          // Arrange — the whole tag payload is decoded once, so an embedded
          // BOM (not at byte offset 0 of the object) is never stream-start
          // material; this pins that the shared BOM-preserving decoder keeps
          // it that way.
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            '',
            '\uFEFFBOM message',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.message).toBe('\uFEFFBOM message');
        });
      });
    });

    describe('Given a tag with a non-hex object pointer', () => {
      describe('When parsing', () => {
        it('Then throws INVALID_OBJECT_ID for the malformed object hex', () => {
          // Arrange
          const badHex = 'z'.repeat(40);
          const content = tagText([`object ${badHex}`, 'type commit', 'tag v1.0', '', 'msg']);

          // Act
          let result: unknown;
          try {
            parseTagContent(DUMMY_ID, content);
          } catch (e) {
            result = e;
          }

          // Assert
          expect(result).toBeInstanceOf(TsgitError);
          expect((result as TsgitError).data).toEqual({
            code: 'INVALID_OBJECT_ID',
            value: badHex,
          });
        });
      });
    });

    describe('Given a parsed tag', () => {
      describe('When parsing', () => {
        it('Then extraHeaders is frozen', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'custom-key value',
            '',
            'msg',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(Object.isFrozen(result.data.extraHeaders)).toBe(true);
        });

        it('Then the returned data object is frozen', () => {
          // Arrange
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            '',
            'msg',
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(Object.isFrozen(result.data)).toBe(true);
        });
      });
    });
    describe('Given a tag holding a byte outside a UTF-8 sequence in each of its texts', () => {
      const bytes = Buffer.from(
        [
          `object ${'b'.repeat(40)}`,
          'type commit',
          'tag v\xE9',
          'tagger J\xE9 <a\xE9@x> 1000 +0000',
          'note n\xE9',
          '',
          'caf\xE9',
          '',
        ].join('\n'),
        'latin1',
      );

      describe('When parsing', () => {
        it('Then each text holds the escape of that byte', () => {
          // Arrange
          const sut = parseTagContent;

          // Act
          const result = sut(DUMMY_ID, bytes);

          // Assert
          expect(result.data).toMatchObject({
            tagName: 'v\uDCE9',
            tagger: { name: 'J\uDCE9', email: 'a\uDCE9@x' },
            extraHeaders: [{ key: 'note', value: 'n\uDCE9' }],
            message: 'caf\uDCE9\n',
          });
        });
      });

      describe('When parsing then serializing', () => {
        it('Then the bytes are unchanged', () => {
          // Arrange
          const sut = serializeTagContent;

          // Act
          const result = sut(parseTagContent(DUMMY_ID, bytes));

          // Assert
          expect(Buffer.compare(result, bytes)).toBe(0);
        });
      });
    });
  });

  describe('serializeTagContent', () => {
    describe('Given a tag', () => {
      describe('When serializing', () => {
        it('Then produces correct format with fields in order', () => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              tagger: {
                name: 'Alice',
                email: 'alice@test.com',
                timestamp: 1000,
                timezoneOffset: '+0000',
              },
              message: 'Release',
              extraHeaders: [],
            },
          };

          // Act
          const result = new TextDecoder().decode(serializeTagContent(tag));

          // Assert
          expect(result).toContain(`object ${'b'.repeat(40)}\n`);
          expect(result).toContain('type commit\n');
          expect(result).toContain('tag v1.0\n');
          expect(result).toContain('tagger Alice <alice@test.com> 1000 +0000\n');
        });
      });
    });

    describe('Given a tag without tagger', () => {
      describe('When serializing', () => {
        it('Then tagger line is omitted', () => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              message: 'msg',
              extraHeaders: [],
            },
          };

          // Act
          const result = new TextDecoder().decode(serializeTagContent(tag));

          // Assert
          expect(result).not.toContain('tagger');
        });
      });
    });

    // Each row isolates one operand of the L124 `tagName === '' ||
    // tagName.includes('\0') || tagName.includes('\n')` guard; the exact
    // reason (rather than just the code) kills the L125 empty-template
    // StringLiteral mutant too.
    describe('Given a tag with an invalid tagName', () => {
      describe('When serializing', () => {
        it.each([
          { tagName: 'v1.0\ninjected', label: 'containing a newline' },
          { tagName: '', label: 'empty' },
          { tagName: 'v1\0bad', label: 'containing a NUL byte' },
        ])('Then throws INVALID_TAG for a tagName $label', ({ tagName }) => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName,
              message: 'msg',
              extraHeaders: [],
            },
          };

          // Act
          let thrown: unknown;
          try {
            serializeTagContent(tag);
          } catch (e) {
            thrown = e;
          }

          // Assert
          expect(thrown).toBeInstanceOf(TsgitError);
          expect((thrown as TsgitError).data).toEqual({
            code: 'INVALID_TAG',
            reason: `invalid tag name: ${tagName}`,
          });
        });
      });
    });

    describe('Given a tag with a valid non-empty tagName', () => {
      describe('When serializing', () => {
        it('Then it does NOT throw (guard does not over-trigger)', () => {
          // Arrange — kills the L124 ConditionalExpression `true` direction and pins
          // the `=== "Stryker was here!"` StringLiteral mutant: a normal name must pass.
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'release-1',
              message: 'msg',
              extraHeaders: [],
            },
          };

          // Act
          const result = new TextDecoder().decode(serializeTagContent(tag));

          // Assert
          expect(result).toContain('tag release-1\n');
        });
      });
    });

    describe('Given a tag with extraHeaders', () => {
      describe('When serializing', () => {
        it('Then extra headers appear with continuation lines', () => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              tagger: {
                name: 'A',
                email: 'a@a.com',
                timestamp: 0,
                timezoneOffset: '+0000',
              },
              message: 'msg',
              extraHeaders: [{ key: 'custom', value: 'line1\nline2' }],
            },
          };

          // Act
          const result = new TextDecoder().decode(serializeTagContent(tag));

          // Assert
          expect(result).toContain('custom line1\n line2\n');
        });
      });
    });
  });

  describe('roundtrip', () => {
    describe('Given a tag', () => {
      describe('When roundtripping parse(serialize(tag))', () => {
        it('Then all fields match', () => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v2.0',
              tagger: {
                name: 'Tagger',
                email: 'tagger@test.com',
                timestamp: 5000,
                timezoneOffset: '-0800',
              },
              message: 'Release v2.0\n\nDetailed description\n',
              gpgSignature: '-----BEGIN PGP SIGNATURE-----\nsig\n-----END PGP SIGNATURE-----',
              extraHeaders: [{ key: 'custom', value: 'val' }],
            },
          };

          // Act
          const bytes = serializeTagContent(tag);
          const result = parseTagContent(DUMMY_ID, bytes);

          // Assert
          expect(result.data).toEqual(tag.data);
        });
      });
    });
  });

  describe('where a tag signature starts', () => {
    const P = '-----BEGIN PGP SIGNATURE-----';
    const E = '-----END PGP SIGNATURE-----';
    const SSH = '-----BEGIN SSH SIGNATURE-----\nabc\n-----END SSH SIGNATURE-----\n';
    const bodyOf = (body: string): Uint8Array =>
      encode(`object ${OBJ_ID}\ntype commit\ntag v1\ntagger T <t@x> 1700000000 +0000\n\n${body}`);

    describe('Given a body holding a line that opens a signature', () => {
      describe('When parsing', () => {
        it.each([
          { label: 'one armor block', message: 'body\n', signature: `${P}\nabc\n${E}\n` },
          {
            label: 'a second armor block after more text',
            message: `body\n${P}\nabc\n${E}\nforged text\n`,
            signature: `${P}\nabc\n${E}\n`,
          },
          {
            label: 'text after the closing line',
            message: 'body\n',
            signature: `${P}\nabc\n${E}\ntrailing\n`,
          },
          { label: 'no closing line', message: 'body\n', signature: `${P}\nabc\n` },
          {
            label: 'an OpenPGP message block',
            message: 'body\n',
            signature: '-----BEGIN PGP MESSAGE-----\nabc\n-----END PGP MESSAGE-----\n',
          },
          {
            label: 'an X.509 block',
            message: 'body\n',
            signature: '-----BEGIN SIGNED MESSAGE-----\nabc\n-----END SIGNED MESSAGE-----\n',
          },
          { label: 'an SSH block', message: 'body\n', signature: SSH },
          {
            label: 'characters after the opening marker',
            message: 'body\n',
            signature: `${P}xyz\nabc\n${E}\n`,
          },
          { label: 'the opening marker first', message: '', signature: `${P}\nabc\n${E}\n` },
          { label: 'the opening marker last, unterminated', message: 'body\n', signature: P },
          {
            label: 'carriage returns',
            message: 'body\n',
            signature: `${P}\r\nabc\r\n${E}\r\n`,
          },
          {
            label: 'an SSH block before an OpenPGP one',
            message: `body\n${SSH}more\n`,
            signature: `${P}\nabc\n${E}\n`,
          },
        ])(
          'Then with $label the signature runs from the last such line to the end',
          ({ message, signature }) => {
            // Arrange
            const sut = parseTagContent;

            // Act
            const result = sut(DUMMY_ID, bodyOf(`${message}${signature}`));

            // Assert
            expect(result.data.gpgSignature).toBe(signature);
            expect(result.data.message).toBe(message);
          },
        );
      });
    });

    describe('Given a body with no line that opens a signature', () => {
      describe('When parsing', () => {
        it.each([
          { label: 'a marker in the middle of a line', body: `body\ntext ${P}\nabc\n${E}\n` },
          { label: 'a marker after a space', body: `body\n ${P}\nabc\n${E}\n` },
          { label: 'a marker in lower case', body: 'body\n-----begin pgp signature-----\nabc\n' },
          { label: 'no marker', body: 'body only\n' },
        ])('Then with $label the tag is unsigned and keeps its whole body', ({ body }) => {
          // Arrange
          const sut = parseTagContent;

          // Act
          const result = sut(DUMMY_ID, bodyOf(body));

          // Assert
          expect(result.data.gpgSignature).toBeUndefined();
          expect(result.data.message).toBe(body);
        });
      });
    });
  });

  describe('signedTagPayload', () => {
    const REQUIRED = `object ${'b'.repeat(40)}\ntype commit\ntag x\ntagger T <t@x> 1700000000 +0000\n`;
    const ARMOR = '-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----\n';
    const bytesOf = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'latin1'));

    describe('Given a signed tag whose header block holds signature headers', () => {
      describe('When reading the bytes its signature covers', () => {
        it.each([
          { label: 'a gpgsig-sha256 header', extra: 'gpgsig-sha256 a\n', kept: '' },
          { label: 'a gpgsig header', extra: 'gpgsig a\n', kept: '' },
          {
            label: 'a folded gpgsig-sha256 header before another header',
            extra: 'gpgsig-sha256 a\n b\n c\nother x\n',
            kept: 'other x\n',
          },
          {
            label: 'both signature headers, folded',
            extra: 'gpgsig a\n b\ngpgsig-sha256 c\n d\n',
            kept: '',
          },
          {
            label: 'the sha256 header before the sha1 one',
            extra: 'gpgsig-sha256 c\n d\ngpgsig a\n b\nK v\n',
            kept: 'K v\n',
          },
          { label: 'the signature header twice', extra: 'gpgsig a\n b\ngpgsig c\n d\n', kept: '' },
          {
            label: 'a signature header with an empty value, folded',
            extra: 'gpgsig \n b\nK v\n',
            kept: 'K v\n',
          },
          { label: 'line ends of CR LF', extra: 'gpgsig a\r\n b\r\n', kept: '' },
          {
            label: 'a header that only starts with gpgsig, folded',
            extra: 'gpgsig2 a\n b\n',
            kept: ' b\n',
          },
          { label: 'a bare gpgsig line, folded', extra: 'gpgsig\n b\n', kept: ' b\n' },
          { label: 'a tab after gpgsig', extra: 'gpgsig\ta\n b\nK v\n', kept: ' b\nK v\n' },
          { label: 'a gpgsig-sha512 header, folded', extra: 'gpgsig-sha512 a\n b\n', kept: ' b\n' },
          {
            label: 'a bare gpgsig-sha256 line, folded',
            extra: 'gpgsig-sha256\n b\nK v\n',
            kept: ' b\nK v\n',
          },
          {
            label: 'a header that only starts with gpgsig-sha256, folded',
            extra: 'gpgsig-sha256x a\n b\nK v\n',
            kept: ' b\nK v\n',
          },
          {
            label: 'a folded header after a signature header',
            extra: 'gpgsig a\n b\nK v\n k2\n',
            kept: 'K v\n k2\n',
          },
          {
            label: 'a folded header before a signature header',
            extra: 'other x\n c1\ngpgsig a\n',
            kept: 'other x\n c1\n',
          },
          {
            label: 'a continuation line parted from its signature header',
            extra: 'gpgsig a\nK v\n b\n',
            kept: 'K v\n b\n',
          },
          {
            label: 'a near miss, a folded header, then a signature header',
            extra: 'gpgsig2 a\n b\nK v\n k2\ngpgsig a\n c\n',
            kept: ' b\nK v\n k2\n',
          },
          {
            label: 'a continuation line under a near miss that follows a folded signature header',
            extra: 'gpgsig a\n b\ngpgsig-sha512 a\n c\nK v\n',
            kept: 'K v\n',
          },
          {
            label: 'a continuation line under a bare line that follows a signature header',
            extra: 'gpgsig \ngpgsig-sha256\n b\nGPGSIG a\n',
            kept: 'GPGSIG a\n',
          },
          {
            label: 'a line of one carriage return after a signature header',
            extra: 'gpgsig a\n\r\nK v\n',
            kept: '\r\nK v\n',
          },
          { label: 'an upper-case name', extra: 'GPGSIG a\n', kept: 'GPGSIG a\n' },
        ])('Then with $label the verifier is handed what git hands it', ({ extra, kept }) => {
          // Arrange
          const sut = signedTagPayload;
          const content = bytesOf(`${REQUIRED}${extra}\nbody\n${ARMOR}`);

          // Act
          const result = sut(content);

          // Assert
          expect(result).toEqual(bytesOf(`${REQUIRED}${kept}\nbody\n`));
        });
      });
    });

    describe('Given a signed tag with a signature header outside its usual place', () => {
      describe('When reading the bytes its signature covers', () => {
        it.each([
          {
            label: 'before the object line',
            signed: `gpgsig a\n b\n${REQUIRED}\nbody\n`,
            payload: `${REQUIRED}\nbody\n`,
          },
          {
            label: 'between the required fields',
            signed: `object ${'b'.repeat(40)}\ngpgsig a\n b\ntype commit\ntag x\n\nbody\n`,
            payload: `object ${'b'.repeat(40)}\ntype commit\ntag x\n\nbody\n`,
          },
          {
            label: 'as the last header, with no blank line before the signature',
            signed: `${REQUIRED}gpgsig a\n`,
            payload: REQUIRED,
          },
          {
            label: 'in the message',
            signed: `${REQUIRED}\nbody\ngpgsig a\n b\n`,
            payload: `${REQUIRED}\nbody\ngpgsig a\n b\n`,
          },
          {
            label: 'after a second blank line',
            signed: `${REQUIRED}K v\n\ngpgsig a\n b\n\nmore\n`,
            payload: `${REQUIRED}K v\n\ngpgsig a\n b\n\nmore\n`,
          },
          {
            label: 'in a message that follows an empty header block',
            signed: '\ngpgsig a\n b\nbody\n',
            payload: '\ngpgsig a\n b\nbody\n',
          },
          {
            label: 'after a message of many blank lines',
            signed: `${REQUIRED}gpgsig a\n\n${'\n'.repeat(4096)}gpgsig b\n`,
            payload: `${REQUIRED}\n${'\n'.repeat(4096)}gpgsig b\n`,
          },
        ])('Then $label it is dropped from the header block only', ({ signed, payload }) => {
          // Arrange
          const sut = signedTagPayload;
          const content = bytesOf(`${signed}${ARMOR}`);

          // Act
          const result = sut(content);

          // Assert
          expect(result).toEqual(bytesOf(payload));
        });
      });
    });

    describe('Given a signed tag holding bytes that are not UTF-8', () => {
      describe('When reading the bytes its signature covers', () => {
        it('Then the kept lines come back byte for byte and the signature header is dropped', () => {
          // Arrange
          const sut = signedTagPayload;
          const content = bytesOf(
            `${REQUIRED}K caf\xE9\ngpgsig \xFF\n \xFE\n\nbody \xE9\xE9\n${ARMOR}`,
          );

          // Act
          const result = sut(content);

          // Assert
          expect(result).toEqual(bytesOf(`${REQUIRED}K caf\xE9\n\nbody \xE9\xE9\n`));
        });
      });
    });

    describe('Given a tag whose message holds two armor blocks', () => {
      describe('When reading the bytes its signature covers', () => {
        it('Then they run to the last block, the first one included', () => {
          // Arrange
          const sut = signedTagPayload;
          const content = bytesOf(`${REQUIRED}\nbody\n${ARMOR}more\n${ARMOR}`);

          // Act
          const result = sut(content);

          // Assert
          expect(result).toEqual(bytesOf(`${REQUIRED}\nbody\n${ARMOR}more\n`));
        });
      });
    });
  });

  describe('signed tag (body-append)', () => {
    describe('Given a TagData with a PGP armor gpgSignature', () => {
      describe('When serializeTagContent', () => {
        it('Then the armor is appended after the message body with no gpgsig header, ending the object with -----END PGP SIGNATURE-----\\n', () => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              tagger: { name: 'A', email: 'a@a.com', timestamp: 0, timezoneOffset: '+0000' },
              message: 'Release v1.0\n',
              gpgSignature:
                '-----BEGIN PGP SIGNATURE-----\n\nZmFrZQ==\n-----END PGP SIGNATURE-----\n',
              extraHeaders: [],
            },
          };

          // Act
          const result = new TextDecoder().decode(serializeTagContent(tag));

          // Assert
          expect(result).not.toContain('gpgsig');
          expect(result).toContain('Release v1.0\n-----BEGIN PGP SIGNATURE-----');
          expect(result.endsWith('-----END PGP SIGNATURE-----\n')).toBe(true);
        });
      });
    });

    describe('Given a serialized signed tag', () => {
      describe('When parseTagContent', () => {
        it('Then gpgSignature is the peeled armor and the message excludes it', () => {
          // Arrange
          const armor = '-----BEGIN PGP SIGNATURE-----\n\nZmFrZQ==\n-----END PGP SIGNATURE-----\n';
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              tagger: { name: 'A', email: 'a@a.com', timestamp: 0, timezoneOffset: '+0000' },
              message: 'Release v1.0\n',
              gpgSignature: armor,
              extraHeaders: [],
            },
          };
          const bytes = serializeTagContent(tag);

          // Act
          const result = parseTagContent(DUMMY_ID, bytes);

          // Assert
          expect(result.data.gpgSignature).toBe(armor);
          expect(result.data.message).toBe('Release v1.0\n');
        });
      });
    });

    describe('Given a serialized signed tag with an SSH armor', () => {
      describe('When serializing then parsing', () => {
        it('Then the SSH armor is appended and peeled identically to a PGP armor', () => {
          // Arrange
          const armor =
            '-----BEGIN SSH SIGNATURE-----\n\nc3NoZmFrZQ==\n-----END SSH SIGNATURE-----\n';
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              tagger: { name: 'A', email: 'a@a.com', timestamp: 0, timezoneOffset: '+0000' },
              message: 'Release v1.0\n',
              gpgSignature: armor,
              extraHeaders: [],
            },
          };

          // Act
          const bytes = serializeTagContent(tag);
          const result = parseTagContent(DUMMY_ID, bytes);

          // Assert
          expect(new TextDecoder().decode(bytes).endsWith('-----END SSH SIGNATURE-----\n')).toBe(
            true,
          );
          expect(result.data.gpgSignature).toBe(armor);
        });
      });
    });

    describe('Given an unsigned annotated tag', () => {
      describe('When serializing then parsing', () => {
        it('Then there is no signature and the message is intact', () => {
          // Arrange
          const tag: Tag = {
            type: 'tag',
            id: DUMMY_ID,
            data: {
              object: OBJ_ID,
              objectType: 'commit',
              tagName: 'v1.0',
              tagger: { name: 'A', email: 'a@a.com', timestamp: 0, timezoneOffset: '+0000' },
              message: 'Release v1.0\n',
              extraHeaders: [],
            },
          };

          // Act
          const bytes = serializeTagContent(tag);
          const result = parseTagContent(DUMMY_ID, bytes);

          // Assert
          expect(result.data.gpgSignature).toBeUndefined();
          expect(result.data.message).toBe('Release v1.0\n');
        });
      });
    });

    describe('Given a tag whose message embeds an armor block followed by trailing text', () => {
      describe('When parseTagContent', () => {
        it('Then the signature runs to the end, trailing text included, as git reads it', () => {
          // Arrange
          const body =
            '-----BEGIN PGP SIGNATURE-----\n\nZmFrZQ==\n-----END PGP SIGNATURE-----\nnot a signature';
          const content = tagText([
            `object ${'b'.repeat(40)}`,
            'type commit',
            'tag v1.0',
            'tagger A <a@a.com> 0 +0000',
            '',
            body,
          ]);

          // Act
          const result = parseTagContent(DUMMY_ID, content);

          // Assert
          expect(result.data.gpgSignature).toBe(body);
          expect(result.data.message).toBe('');
        });
      });
    });
  });

  describe('property-based tests', () => {
    describe('Given the roundtrip property "parseTagContent(id, serializeTagContent(tag)) preserves all fields"', () => {
      describe('When sampled', () => {
        it('Then it holds', () => {
          // Arrange
          const arbIdentity = fc.record({
            name: fc
              .string({ maxLength: 20 })
              .filter((s) => !s.includes('<') && !s.includes('>') && !s.includes('\n')),
            email: fc
              .string({ maxLength: 20 })
              .filter(
                (s) =>
                  !s.includes('<') && !s.includes('>') && !s.includes(' ') && !s.includes('\n'),
              ),
            timestamp: fc.integer({ min: 0, max: 9999999999 }),
            timezoneOffset: fc
              .tuple(
                fc.constantFrom('+', '-'),
                fc.integer({ min: 0, max: 12 }),
                fc.constantFrom(0, 30),
              )
              .map(
                ([sign, h, m]) =>
                  `${sign}${h.toString().padStart(2, '0')}${m.toString().padStart(2, '0')}`,
              ),
          });

          const arbTagData = fc.record({
            object: arbObjectId(40),
            objectType: fc.constantFrom(
              'blob' as const,
              'tree' as const,
              'commit' as const,
              'tag' as const,
            ),
            tagName: fc
              .string({ minLength: 1, maxLength: 30 })
              .filter((s) => !s.includes('\0') && !s.includes('\n') && !s.includes(' ')),
            tagger: fc.option(arbIdentity, { nil: undefined }),
            message: fc.string({ maxLength: 100 }).filter((s) => !s.includes('\0')),
            extraHeaders: fc.constant(
              [] as ReadonlyArray<{ readonly key: string; readonly value: string }>,
            ),
          });

          // Act + Assert
          fc.assert(
            fc.property(arbTagData, (data) => {
              const tagData =
                data.tagger !== undefined
                  ? {
                      object: data.object,
                      objectType: data.objectType,
                      tagName: data.tagName,
                      tagger: data.tagger,
                      message: data.message,
                      extraHeaders: data.extraHeaders,
                    }
                  : {
                      object: data.object,
                      objectType: data.objectType,
                      tagName: data.tagName,
                      message: data.message,
                      extraHeaders: data.extraHeaders,
                    };
              const tag: Tag = {
                type: 'tag',
                id: DUMMY_ID,
                data: tagData,
              };
              const bytes = serializeTagContent(tag);
              const result = parseTagContent(DUMMY_ID, bytes);
              expect(result.data).toEqual(tag.data);
            }),
          );
        });
      });
    });
  });
});
