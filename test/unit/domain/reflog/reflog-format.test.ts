import { describe, expect, it } from 'vitest';
import { TsgitError } from '../../../../src/domain/error.js';
import type { AuthorIdentity } from '../../../../src/domain/objects/index.js';
import { ObjectId, ZERO_OID } from '../../../../src/domain/objects/index.js';
import type { ReflogEntry } from '../../../../src/domain/reflog/reflog-entry.js';
import {
  parseReflog,
  parseReflogBytes,
  parseReflogLenientBytes,
  parseReflogLine,
  sanitizeReflogMessage,
  serializeReflogLine,
  serializeReflogRewriteLine,
  serializeReflogRewriteLineBytes,
} from '../../../../src/domain/reflog/reflog-format.js';

const ENCODER = new TextEncoder();

/**
 * Builds a Uint8Array from a mix of ASCII strings (UTF-8 encoded) and raw
 * byte values, so a test can drop a specific non-UTF-8 byte (e.g. a latin1
 * 0xE9) at an exact position without fighting string-literal escaping.
 */
function bytesFrom(...parts: ReadonlyArray<string | number>): Uint8Array {
  const chunks = parts.map((part) =>
    typeof part === 'number' ? Uint8Array.of(part) : ENCODER.encode(part),
  );
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const OID_A = ObjectId.from('a'.repeat(40));
const OID_B = ObjectId.from('b'.repeat(40));

const IDENTITY: AuthorIdentity = {
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  timestamp: 1716240000,
  timezoneOffset: '+0000',
};

const ENTRY: ReflogEntry = {
  oldId: OID_A,
  newId: OID_B,
  identity: IDENTITY,
  message: 'commit: second',
};

function expectInvalidReflogEntry(act: () => unknown, expectedReason: string): void {
  try {
    act();
    expect.fail('expected INVALID_REFLOG_ENTRY');
  } catch (err) {
    expect(err).toBeInstanceOf(TsgitError);
    expect((err as TsgitError).data).toEqual({
      code: 'INVALID_REFLOG_ENTRY',
      reason: expectedReason,
    });
  }
}

describe('serializeReflogLine', () => {
  describe('Given an entry', () => {
    describe('When serializing', () => {
      it('Then produces an LF-terminated old/new/identity TAB message line', () => {
        // Arrange
        const entry = ENTRY;

        // Act
        const line = serializeReflogLine(entry, 40);

        // Assert
        expect(line).toBe(
          `${OID_A} ${OID_B} Ada Lovelace <ada@example.com> 1716240000 +0000\tcommit: second\n`,
        );
      });
    });
  });

  describe('Given a first entry with ZERO_OID old id', () => {
    describe('When serializing', () => {
      it('Then the old field is 40 zeros', () => {
        // Arrange
        const entry: ReflogEntry = {
          ...ENTRY,
          oldId: ZERO_OID,
          message: 'commit (initial): add readme',
        };

        // Act
        const line = serializeReflogLine(entry, 40);

        // Assert
        expect(line.startsWith(`${ZERO_OID} ${OID_B} `)).toBe(true);
      });
    });
  });

  describe('Given an empty message', () => {
    describe('When serializing', () => {
      it('Then no TAB is written before the line feed', () => {
        // Arrange — git appends the TAB + message only when the message is
        // non-empty (`if (msg && *msg)`); an empty message ends at the timezone.
        const entry: ReflogEntry = { ...ENTRY, message: '' };

        // Act
        const line = serializeReflogLine(entry, 40);

        // Assert
        expect(line.endsWith('+0000\n')).toBe(true);
        expect(line.includes('\t')).toBe(false);
      });
    });
  });

  describe('Given a message containing a line break', () => {
    describe('When serializing', () => {
      it.each([
        { message: 'first\nsecond', label: 'an LF' },
        { message: 'first\rsecond', label: 'a CR' },
      ])('Then throws INVALID_REFLOG_ENTRY for $label', ({ message }) => {
        // Arrange
        const entry: ReflogEntry = { ...ENTRY, message };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogLine(entry, 40),
          'message contains a line break',
        );
      });
    });
  });

  describe('Given an old id shorter than the repository hex width', () => {
    describe('When serializing at hexLength 64', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange — OID_A/OID_B are 40-hex (SHA-1 width); the repo is SHA-256.
        const entry: ReflogEntry = { ...ENTRY, oldId: OID_A };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogLine(entry, 64),
          'object id does not match the repository oid width',
        );
      });
    });
  });

  describe('Given a new id shorter than the repository hex width', () => {
    describe('When serializing at hexLength 64', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange — the old id alone is 64-hex; the new id is still 40-hex,
        // proving the `||` guard's second arm fires independently of the first.
        const entry: ReflogEntry = {
          ...ENTRY,
          oldId: ObjectId.from('a'.repeat(64)),
          newId: OID_B,
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogLine(entry, 64),
          'object id does not match the repository oid width',
        );
      });
    });
  });

  describe('Given an entry whose time is not a safe integer', () => {
    describe('When serializing', () => {
      it.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1])(
        'Then the time %s is refused',
        (timestamp) => {
          // Arrange
          const entry: ReflogEntry = { ...ENTRY, identity: { ...IDENTITY, timestamp } };

          // Act & Assert
          expectInvalidReflogEntry(() => serializeReflogLine(entry, 40), 'invalid identity');
        },
      );
    });
  });

  describe('Given an entry whose identity timestamp is zero', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange
        const entry: ReflogEntry = { ...ENTRY, identity: { ...IDENTITY, timestamp: 0 } };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogLine(entry, 40),
          'timestamp must be non-zero',
        );
      });
    });
  });
});

describe('serializeReflogRewriteLine', () => {
  describe('Given an empty message', () => {
    describe('When serializing', () => {
      it('Then a trailing TAB is written before the line feed', () => {
        // Arrange — git's expire/delete rewrite writer always emits the TAB,
        // even for an empty message (unlike the append writer).
        const entry: ReflogEntry = { ...ENTRY, message: '' };

        // Act
        const line = serializeReflogRewriteLine(entry, 40);

        // Assert
        expect(line).toBe(`${OID_A} ${OID_B} Ada Lovelace <ada@example.com> 1716240000 +0000\t\n`);
      });
    });
  });

  describe('Given a non-empty message', () => {
    describe('When serializing', () => {
      it('Then the bytes are identical to serializeReflogLine', () => {
        // Arrange
        const entry = ENTRY;

        // Act
        const rewriteLine = serializeReflogRewriteLine(entry, 40);

        // Assert
        expect(rewriteLine).toBe(serializeReflogLine(entry, 40));
      });
    });
  });

  describe('Given a message containing an LF', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange
        const entry: ReflogEntry = { ...ENTRY, message: 'first\nsecond' };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLine(entry, 40),
          'message contains a line break',
        );
      });
    });
  });

  describe('Given a message carrying a bare CR', () => {
    describe('When serializing', () => {
      it('Then the CR is emitted verbatim in the message bytes', () => {
        // Arrange — a CRLF reflog file parses to messages with a trailing \r;
        // git's rewrite writes that byte back untouched (measured, 2.55.0).
        const entry: ReflogEntry = { ...ENTRY, message: 'crlf tail\r' };

        // Act
        const result = serializeReflogRewriteLine(entry, 40);

        // Assert
        expect(result.endsWith('\tcrlf tail\r\n')).toBe(true);
      });
    });
  });

  describe('Given an old id shorter than the repository hex width', () => {
    describe('When serializing at hexLength 64', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange — OID_A/OID_B are 40-hex (SHA-1 width); the repo is SHA-256.
        const entry: ReflogEntry = { ...ENTRY, oldId: OID_A };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLine(entry, 64),
          'object id does not match the repository oid width',
        );
      });
    });
  });

  describe('Given an entry whose time is not a safe integer', () => {
    describe('When serializing', () => {
      it.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1])(
        'Then the time %s is refused',
        (timestamp) => {
          // Arrange
          const entry: ReflogEntry = { ...ENTRY, identity: { ...IDENTITY, timestamp } };

          // Act & Assert
          expectInvalidReflogEntry(() => serializeReflogRewriteLine(entry, 40), 'invalid identity');
        },
      );
    });
  });

  describe('Given an entry whose identity timestamp is zero', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange
        const entry: ReflogEntry = { ...ENTRY, identity: { ...IDENTITY, timestamp: 0 } };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLine(entry, 40),
          'timestamp must be non-zero',
        );
      });
    });
  });
});

describe('parseReflogLine', () => {
  describe('Given a well-formed line', () => {
    describe('When parsing', () => {
      it('Then returns the entry with all fields', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} Ada Lovelace <ada@example.com> 1716240000 +0000\tcommit: second`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry).toEqual(ENTRY);
      });
    });
  });

  describe('Given a line with an empty message', () => {
    describe('When parsing', () => {
      it('Then message is the empty string', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} Ada Lovelace <ada@example.com> 1716240000 +0000\t`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry.message).toBe('');
      });
    });
  });

  describe('Given a message containing spaces', () => {
    describe('When parsing', () => {
      it('Then the whole message after TAB is kept', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} Ada Lovelace <ada@example.com> 1716240000 +0000\tmerge topic: Fast-forward`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry.message).toBe('merge topic: Fast-forward');
      });
    });
  });

  describe('Given a TAB inside the message', () => {
    describe('When parsing', () => {
      it('Then only the first TAB after the identity separates, and the message keeps its own', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\ta  b\tc`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry.message).toBe('a  b\tc');
      });
    });
  });

  describe('Given a TAB inside the identity', () => {
    describe('When parsing', () => {
      it.each([
        { label: 'name', identity: 'J\tX <a@x>', name: 'J\tX', email: 'a@x' },
        { label: 'email', identity: 'J <a\t@x>', name: 'J', email: 'a\t@x' },
      ])('Then the $label keeps it, as git does', ({ identity, name, email }) => {
        // Arrange
        const line = `${OID_A} ${OID_B} ${identity} 1716240000 +0000\tone`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry.identity).toEqual({
          name,
          email,
          timestamp: 1716240000,
          timezoneOffset: '+0000',
        });
        expect(entry.message).toBe('one');
      });
    });
  });

  describe('Given a line with no bracket in its identity, and two pairs in its message', () => {
    describe('When parsing', () => {
      it('Then it is refused, as git skips it, and no field is read out of the message', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} J\tX 1716240000 +0000\tm > n <x> 1716240000 +0000\tz`;

        // Act & Assert
        expectInvalidReflogEntry(() => parseReflogLine(line, 40), 'invalid identity');
      });
    });
  });

  describe('Given an identity whose name contains spaces', () => {
    describe('When parsing', () => {
      it('Then the identity round-trips', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} Ada Augusta Lovelace <ada@example.com> 1716240000 +0000\tx`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry.identity.name).toBe('Ada Augusta Lovelace');
      });
    });
  });

  describe('Given a tab-less line with a valid committer', () => {
    describe('When parsing', () => {
      it('Then the message is empty', () => {
        // Arrange — git writes an empty-message reflog entry with no TAB; the
        // committer runs to the end of the line.
        const line = `${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000`;

        // Act
        const entry = parseReflogLine(line, 40);

        // Assert
        expect(entry.message).toBe('');
        expect(entry.identity.name).toBe('Ada');
      });
    });
  });

  describe('Given a malformed line', () => {
    describe('When parsing', () => {
      it.each([
        {
          line: `${'a'.repeat(39)} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx`,
          reason: 'misplaced field separator',
          // a 39-char OID shifts the index-40 separator off; the separator
          // guard fires before OID validation.
          label: 'a short old OID',
        },
        {
          line: `${OID_A} ${'g'.repeat(40)} Ada <ada@example.com> 1716240000 +0000\tx`,
          reason: 'invalid object id',
          label: 'a non-hex new OID',
        },
        {
          line: `${OID_A}X${OID_B} Ada <ada@example.com> 1716240000 +0000\tx`,
          reason: 'misplaced field separator',
          label: 'a non-space field-separator at index 40 (between old and new OID)',
        },
        {
          line: `${OID_A} ${OID_B}X Ada <ada@example.com> 1716240000 +0000\tx`,
          reason: 'misplaced field separator',
          label: 'a non-space field-separator at index 81 (between new OID and identity)',
        },
        {
          line: `${OID_A} ${OID_B} no-brackets 1716240000 +0000\tx`,
          reason: 'invalid identity',
          label: 'an unparseable identity (no angle-bracketed email)',
        },
      ])('Then throws INVALID_REFLOG_ENTRY for $label', ({ line, reason }) => {
        // Arrange & Act & Assert
        expectInvalidReflogEntry(() => parseReflogLine(line, 40), reason);
      });
    });
  });

  describe('Given a malformed identity in a reflog line', () => {
    describe('When parsing', () => {
      it('Then it throws a TsgitError, not a bare Error', () => {
        // Arrange — `parseIdentity` rejects this: no angle-bracketed email.
        const line = `${OID_A} ${OID_B} no-brackets 1716240000 +0000\tx`;

        // Act
        let result: unknown;
        try {
          parseReflogLine(line, 40);
        } catch (error) {
          result = error;
        }

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect((result as TsgitError).data.code).toBe('INVALID_REFLOG_ENTRY');
      });
    });
  });

  describe('Given a reflog line whose timestamp is zero', () => {
    describe('When parsing', () => {
      it('Then throws INVALID_REFLOG_ENTRY with the zero-timestamp reason', () => {
        // Arrange
        const line = `${OID_A} ${OID_B} Ada <ada@example.com> 0 +0000\tcommit: x`;

        // Act & Assert
        expectInvalidReflogEntry(() => parseReflogLine(line, 40), 'zero timestamp');
      });
    });
  });

  describe('Given a reflog line whose timestamp is not a number', () => {
    describe('When parsing', () => {
      it('Then throws INVALID_REFLOG_ENTRY with the invalid-identity reason', () => {
        // Arrange — a distinct guard from the zero-timestamp one: neither
        // test can pass by the other guard firing instead.
        const line = `${OID_A} ${OID_B} Ada <ada@example.com> not-a-number +0200\tcommit: x`;

        // Act & Assert
        expectInvalidReflogEntry(() => parseReflogLine(line, 40), 'invalid identity');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// SHA-256 (hexLength 64) — git-written literal bytes, captured from
// `git init --object-format=sha256; git commit` (real git 2.55.0, signing
// off). A round-trip through tsgit's own serialize/parse proves nothing here
// (both sides would agree on a shared bug); only git-written bytes do.
// ---------------------------------------------------------------------------

const SHA256_COMMIT_OID = ObjectId.from(
  '0e3459f47ec2fad125795139fdcfdb3e37bd10b3a19e1d5f423476371a28d0e5',
);
const SHA256_ZERO_OID = ObjectId.from('0'.repeat(64));

describe('Given a git-written SHA-256 reflog line', () => {
  describe('When parseReflogLine reads it at hexLength 64', () => {
    it('Then oldId, newId, identity and message match', () => {
      // Arrange — literal bytes from .git/logs/HEAD in a real
      // `git init --object-format=sha256` repository's first commit.
      const line =
        `${SHA256_ZERO_OID} ${SHA256_COMMIT_OID} Ada Lovelace <ada@example.com> ` +
        '1716240000 +0000\tcommit (initial): first commit';

      // Act
      const entry = parseReflogLine(line, 64);

      // Assert
      expect(entry).toEqual({
        oldId: SHA256_ZERO_OID,
        newId: SHA256_COMMIT_OID,
        identity: {
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          timestamp: 1716240000,
          timezoneOffset: '+0000',
        },
        message: 'commit (initial): first commit',
      });
    });
  });
});

describe('Given a create entry in a SHA-256 repository', () => {
  describe('When serializeReflogLine writes it', () => {
    it('Then the old id is 64 zeros and the bytes equal git’s literal line', () => {
      // Arrange
      const entry: ReflogEntry = {
        oldId: SHA256_ZERO_OID,
        newId: SHA256_COMMIT_OID,
        identity: {
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          timestamp: 1716240000,
          timezoneOffset: '+0000',
        },
        message: 'commit (initial): first commit',
      };

      // Act
      const line = serializeReflogLine(entry, 64);

      // Assert — byte-equal to the literal git-written line (LF appended)
      expect(line).toBe(
        `${SHA256_ZERO_OID} ${SHA256_COMMIT_OID} Ada Lovelace <ada@example.com> ` +
          '1716240000 +0000\tcommit (initial): first commit\n',
      );
    });
  });
});

describe('parseReflog', () => {
  describe('Given a multi-line reflog file', () => {
    describe('When parsing', () => {
      it('Then returns entries oldest-first', () => {
        // Arrange
        const first: ReflogEntry = { ...ENTRY, oldId: ZERO_OID, message: 'commit (initial): a' };
        const second: ReflogEntry = { ...ENTRY, message: 'commit: b' };
        const content = `${serializeReflogLine(first, 40)}${serializeReflogLine(second, 40)}`;

        // Act
        const entries = parseReflog(content, 40);

        // Assert
        expect(entries).toEqual([first, second]);
      });
    });
  });

  describe('Given a reflog file with a trailing blank line', () => {
    describe('When parsing', () => {
      it('Then the blank line is tolerated', () => {
        // Arrange — the file ends `\n\n`, so the split yields an empty final
        // element the filter must drop (parseReflogLine('') throws).
        const content = `${serializeReflogLine(ENTRY, 40)}\n`;

        // Act
        const entries = parseReflog(content, 40);

        // Assert
        expect(entries).toEqual([ENTRY]);
      });
    });
  });

  describe('Given an empty string', () => {
    describe('When parsing', () => {
      it('Then returns an empty array', () => {
        // Arrange
        const content = '';

        // Act
        const entries = parseReflog(content, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a reflog file with a malformed line', () => {
    describe('When parsing', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange — a tab-less garbage line is now read as an empty-message
        // entry, so it fails on the misplaced field separator (too short for
        // the index-40 space) rather than a missing tab.
        const content = `${serializeReflogLine(ENTRY, 40)}garbage line\n`;

        // Act & Assert
        expectInvalidReflogEntry(() => parseReflog(content, 40), 'misplaced field separator');
      });
    });
  });

  describe('Given a reflog file whose final line has no terminating LF', () => {
    describe('When parsing', () => {
      it('Then the unterminated entry is dropped rather than throwing', () => {
        // Arrange
        const first: ReflogEntry = { ...ENTRY, oldId: ZERO_OID, message: 'commit (initial): a' };
        const second: ReflogEntry = { ...ENTRY, message: 'commit: b' };
        const third: ReflogEntry = { ...ENTRY, message: 'commit: c' };
        const content =
          `${serializeReflogLine(first, 40)}${serializeReflogLine(second, 40)}` +
          serializeReflogLine(third, 40).replace(/\n$/, '');

        // Act
        const entries = parseReflog(content, 40);

        // Assert
        expect(entries).toEqual([first, second]);
      });
    });
  });

  describe('Given a reflog file that is a single unterminated line', () => {
    describe('When parsing', () => {
      it('Then returns an empty array', () => {
        // Arrange
        const content = 'garbage line';

        // Act
        const entries = parseReflog(content, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });
});

describe('parseReflogBytes', () => {
  describe('Given a line whose identity name and message each carry a non-UTF-8 byte', () => {
    describe('When parsing', () => {
      it('Then the strings carry the escape of the byte and raw carries the exact on-disk bytes', () => {
        // Arrange — a latin1 0xE9 ("é" in ISO-8859-1) is not valid UTF-8 on
        // its own, in both the identity name and the message.
        const line = bytesFrom(
          `${OID_A} ${OID_B} Ad`,
          0xe9,
          ' Lovelace <ada@example.com> 1716240000 +0000\tcommit: caf',
          0xe9,
          '\n',
        );

        // Act
        const entries = parseReflogBytes(line, 40);

        // Assert
        expect(entries).toHaveLength(1);
        const sut = entries[0] as ReflogEntry;
        expect(sut.identity.name).toBe('Ad\uDCE9 Lovelace');
        expect(sut.message).toBe('commit: caf\uDCE9');
        expect(sut.raw?.identity).toEqual(bytesFrom('Ad', 0xe9, ' Lovelace <ada@example.com>'));
        expect(sut.raw?.message).toEqual(bytesFrom('commit: caf', 0xe9));
      });
    });
  });

  describe('Given a line whose identity email carries a non-UTF-8 byte', () => {
    describe('When parsing', () => {
      it('Then the email carries the escape of the byte', () => {
        // Arrange
        const line = bytesFrom(
          `${OID_A} ${OID_B} Ada <ad`,
          0xe9,
          '@example.com> 1716240000 +0000\tx\n',
        );
        const sut = parseReflogBytes;

        // Act
        const result = sut(line, 40);

        // Assert
        expect(result[0]?.identity.email).toBe('ad\uDCE9@example.com');
      });
    });
  });

  describe('Given a line whose identity name carries a legitimate multi-byte UTF-8 character', () => {
    describe('When parsing', () => {
      it('Then the character decodes correctly rather than mojibake', () => {
        // Arrange — "é" as a valid 2-byte UTF-8 sequence (0xC3 0xA9), not a
        // corruption; the byte parser must decode it, not latin1-mangle it.
        const line = bytesFrom(
          `${OID_A} ${OID_B} Café Owner <ada@example.com> 1716240000 +0000\tx\n`,
        );

        // Act
        const entries = parseReflogBytes(line, 40);

        // Assert
        expect(entries[0]?.identity.name).toBe('Café Owner');
      });
    });
  });

  describe('Given a tab-less line (empty message)', () => {
    describe('When parsing', () => {
      it('Then raw.message is empty and the display message is the empty string', () => {
        // Arrange
        const line = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\n`);

        // Act
        const entries = parseReflogBytes(line, 40);

        // Assert
        const sut = entries[0] as ReflogEntry;
        expect(sut.message).toBe('');
        expect(sut.raw?.message).toEqual(new Uint8Array(0));
      });
    });
  });

  describe('Given a trailing blank line', () => {
    describe('When parsing', () => {
      it('Then the blank line is tolerated', () => {
        // Arrange
        // A REAL trailing blank line: the file ends `\n\n`, so the split
        // yields an empty final element the strict filter must drop —
        // parseReflogLine('') throws, so this filter is load-bearing.
        const line = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n\n`);

        // Act
        const entries = parseReflogBytes(line, 40);

        // Assert
        expect(entries).toHaveLength(1);
      });
    });
  });

  describe('Given a reflog file with a malformed line', () => {
    describe('When parsing', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange
        const line = bytesFrom(
          `${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`,
          'garbage line\n',
        );

        // Act & Assert
        expectInvalidReflogEntry(() => parseReflogBytes(line, 40), 'misplaced field separator');
      });
    });
  });

  describe('Given a line whose timestamp is zero', () => {
    describe('When parsing', () => {
      it('Then throws INVALID_REFLOG_ENTRY with the zero-timestamp reason', () => {
        // Arrange — the strict byte parser reuses parseReflogLine's grammar,
        // so the zero-timestamp refusal is reachable through it directly.
        const line = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 0 +0000\tcommit: x\n`);

        // Act & Assert
        expectInvalidReflogEntry(() => parseReflogBytes(line, 40), 'zero timestamp');
      });
    });
  });
});

describe('parseReflogLenientBytes', () => {
  describe('Given a garbage line between two valid entries', () => {
    describe('When parsing', () => {
      it('Then the garbage line is skipped and both valid entries carry their raw bytes', () => {
        // Arrange
        const line = bytesFrom(
          `${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tfirst\n`,
          'garbage line\n',
          `${OID_B} ${OID_A} Ada <ada@example.com> 1716240000 +0000\tsecond\n`,
        );

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries.map((e) => e.message)).toEqual(['first', 'second']);
        expect(entries[0]?.raw).toBeDefined();
        expect(entries[1]?.raw).toBeDefined();
      });
    });
  });

  describe('Given a line whose misplaced separator falls at the old/new id boundary', () => {
    describe('When parsing', () => {
      it('Then the line is skipped without constructing an error', () => {
        // Arrange — the SP at index 40 (old/new id boundary) is replaced,
        // isolating this guard from the second separator check.
        const line = bytesFrom(
          `${'a'.repeat(40)}X${'b'.repeat(40)} Ada <ada@example.com> 1716240000 +0000\tx\n`,
        );

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a line whose misplaced separator falls at the new-id/identity boundary', () => {
    describe('When parsing', () => {
      it('Then the line is skipped without constructing an error', () => {
        // Arrange — the SP at index 81 (new id/identity boundary) is
        // replaced while the old/new id boundary stays correct, isolating
        // this guard from the first separator check.
        const line = bytesFrom(`${OID_A} ${OID_B}X Ada <ada@example.com> 1716240000 +0000\tx\n`);

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a line that passes the cheap separator pre-check but fails deeper validation', () => {
    describe('When parsing', () => {
      it('Then the line is skipped', () => {
        // Arrange — non-hex characters in the old id; both separator
        // positions are correct, so this only fails inside parseReflogLine.
        const line = bytesFrom(
          `${'g'.repeat(40)} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`,
        );

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a trailing blank line', () => {
    describe('When parsing', () => {
      it('Then the blank line is tolerated', () => {
        // Arrange
        // A REAL trailing blank line (file ends `\n\n`): the empty final
        // element fails the separator pre-check and is skipped.
        const line = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n\n`);

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries).toHaveLength(1);
      });
    });
  });

  describe('Given a line whose timestamp is zero', () => {
    describe('When parsing', () => {
      it('Then the line is skipped rather than throwing', () => {
        // Arrange — the isolated lenient-path counterpart to the strict
        // zero-timestamp refusal above.
        const line = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 0 +0000\tcommit: x\n`);

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a `>` inside the identity name', () => {
    describe('When parsing', () => {
      it('Then the name is kept up to the LAST `>`, matching the string-tier parser', () => {
        // Arrange — pinned against the string-tier divergence from git: the
        // byte tier must not change which lines tsgit accepts or how it
        // splits the identity.
        const line = bytesFrom(
          `${OID_A} ${OID_B} x>y <probe@example.com> 1700000002 +0200\tcommit: c2\n`,
        );

        // Act
        const entries = parseReflogLenientBytes(line, 40);

        // Assert
        expect(entries[0]?.identity.name).toBe('x>y');
        expect(entries[0]?.identity.email).toBe('probe@example.com');
      });
    });
  });

  describe('Given an empty byte array', () => {
    describe('When parsing', () => {
      it('Then returns an empty array', () => {
        // Arrange
        const content = new Uint8Array(0);

        // Act
        const entries = parseReflogLenientBytes(content, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a file holding ONLY garbage lines', () => {
    describe('When parsing', () => {
      it('Then returns an empty array', () => {
        // Arrange
        const content = bytesFrom('garbage one\ngarbage two\n');

        // Act
        const entries = parseReflogLenientBytes(content, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a file that is a single VALID unterminated line', () => {
    describe('When parsing', () => {
      it('Then returns an empty array — the LF rule alone drops it', () => {
        // Arrange — a line the per-line predicate would ACCEPT, so only the
        // file-level must-end-with-LF rule can be responsible for the drop.
        const content = bytesFrom(serializeReflogLine(ENTRY, 40).slice(0, -1));

        // Act
        const entries = parseReflogLenientBytes(content, 40);

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a well-formed multi-line file', () => {
    describe('When parsing', () => {
      it('Then every entry survives in file order with its own raw slices', () => {
        // Arrange
        const second: ReflogEntry = { ...ENTRY, oldId: ENTRY.newId, newId: ENTRY.oldId };
        const content = bytesFrom(serializeReflogLine(ENTRY, 40), serializeReflogLine(second, 40));

        // Act
        const entries = parseReflogLenientBytes(content, 40);

        // Assert
        expect(entries).toHaveLength(2);
        expect(entries[0]?.newId).toBe(ENTRY.newId);
        expect(entries[1]?.newId).toBe(second.newId);
        expect(entries[1]?.raw?.message).toEqual(bytesFrom(second.message));
      });
    });
  });

  describe('Given a message opening with a UTF-8 byte-order mark', () => {
    describe('When parsing', () => {
      it('Then the display string keeps the BOM — it is file content, not decoder bookkeeping', () => {
        // Arrange
        const content = bytesFrom(
          `${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\t`,
          0xef,
          0xbb,
          0xbf,
          'wip\n',
        );

        // Act
        const entries = parseReflogLenientBytes(content, 40);

        // Assert
        expect(entries[0]?.message).toBe('\uFEFFwip');
      });
    });
  });

  describe('Given a message carrying a non-UTF-8 byte', () => {
    describe('When parsing', () => {
      it('Then the message carries the escape of the byte', () => {
        // Arrange
        const content = bytesFrom(
          `${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\t`,
          'caf',
          0xe9,
          '\n',
        );
        const sut = parseReflogLenientBytes;

        // Act
        const result = sut(content, 40);

        // Assert
        expect(result[0]?.message).toBe('caf\uDCE9');
      });
    });
  });

  describe('Given a parsed entry and the source buffer', () => {
    describe('When the raw slices are inspected', () => {
      it('Then they are copies that share no buffer with the file bytes', () => {
        // Arrange — a view would pin the whole file alive through one
        // retained entry and let a caller mutate a sibling's bytes.
        const content = bytesFrom(serializeReflogLine(ENTRY, 40));

        // Act
        const entries = parseReflogLenientBytes(content, 40);

        // Assert
        expect(entries[0]?.raw?.message.buffer).not.toBe(content.buffer);
        expect(entries[0]?.raw?.identity.buffer).not.toBe(content.buffer);
      });
    });
  });
});

describe('serializeReflogRewriteLineBytes', () => {
  describe('Given an entry parsed from bytes carrying raw slices', () => {
    describe('When serializing', () => {
      it('Then the original on-disk bytes are re-emitted exactly', () => {
        // Arrange
        const original = bytesFrom(
          `${OID_A} ${OID_B} Ad`,
          0xe9,
          ' Lovelace <ada@example.com> 1716240000 +0000\tcommit: caf',
          0xe9,
          '\n',
        );
        const [sut] = parseReflogBytes(original, 40);

        // Act
        const rewritten = serializeReflogRewriteLineBytes(sut as ReflogEntry, 40);

        // Assert
        expect(rewritten).toEqual(original);
      });
    });
  });

  describe('Given an entry with no raw slices', () => {
    describe('When serializing', () => {
      it('Then it falls back to the UTF-8-encoded string rewrite serializer', () => {
        // Arrange
        const entry: ReflogEntry = { ...ENTRY, message: '' };

        // Act
        const result = serializeReflogRewriteLineBytes(entry, 40);

        // Assert
        expect(result).toEqual(new TextEncoder().encode(serializeReflogRewriteLine(entry, 40)));
      });
    });

    describe('When serializing a message that holds an escape', () => {
      it('Then the escaped byte is written back', () => {
        // Arrange
        const entry: ReflogEntry = { ...ENTRY, message: 'caf\uDCE9' };
        const sut = serializeReflogRewriteLineBytes;

        // Act
        const result = sut(entry, 40);

        // Assert
        expect(result).toEqual(
          bytesFrom(
            `${OID_A} ${OID_B} Ada Lovelace <ada@example.com> 1716240000 +0000\t`,
            'caf',
            0xe9,
            '\n',
          ),
        );
      });
    });
  });

  describe('Given an entry whose identity timestamp is zero', () => {
    describe('When serializing with raw slices present', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange
        const original = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`);
        const [parsed] = parseReflogBytes(original, 40);
        const entry: ReflogEntry = {
          ...(parsed as ReflogEntry),
          identity: { ...(parsed as ReflogEntry).identity, timestamp: 0 },
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLineBytes(entry, 40),
          'timestamp must be non-zero',
        );
      });
    });
  });

  describe('Given raw message bytes containing an LF', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY — a raw LF would forge an extra reflog line', () => {
        // Arrange
        const original = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`);
        const [parsed] = parseReflogBytes(original, 40);
        const entry: ReflogEntry = {
          ...(parsed as ReflogEntry),
          raw: {
            identity: (parsed as ReflogEntry).raw?.identity as Uint8Array,
            message: bytesFrom('a\nforged'),
          },
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLineBytes(entry, 40),
          'message contains a line break',
        );
      });
    });
  });

  describe('Given raw identity bytes containing an LF', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY — a raw LF would forge an extra reflog line', () => {
        // Arrange
        const original = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`);
        const [parsed] = parseReflogBytes(original, 40);
        const entry: ReflogEntry = {
          ...(parsed as ReflogEntry),
          raw: {
            identity: bytesFrom('Ada\n<ada@example.com>'),
            message: (parsed as ReflogEntry).raw?.message as Uint8Array,
          },
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLineBytes(entry, 40),
          'invalid identity',
        );
      });
    });
  });

  describe('Given a raw-carrying entry whose timezone offset is not a signed four-digit zone', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY — the zone is re-emitted unvalidated by no other guard', () => {
        // Arrange — a crafted zone could otherwise smuggle arbitrary bytes
        // (even an LF and a forged second line) into the rewrite output.
        const original = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`);
        const [parsed] = parseReflogBytes(original, 40);
        const entry: ReflogEntry = {
          ...(parsed as ReflogEntry),
          identity: { ...(parsed as ReflogEntry).identity, timezoneOffset: 'ZZZZ' },
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLineBytes(entry, 40),
          'invalid identity',
        );
      });
    });
  });

  describe('Given a raw-carrying entry whose timestamp is not a safe integer', () => {
    describe('When serializing', () => {
      it('Then throws INVALID_REFLOG_ENTRY', () => {
        // Arrange
        const original = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`);
        const [parsed] = parseReflogBytes(original, 40);
        const entry: ReflogEntry = {
          ...(parsed as ReflogEntry),
          identity: { ...(parsed as ReflogEntry).identity, timestamp: Number.NaN },
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLineBytes(entry, 40),
          'invalid identity',
        );
      });
    });
  });

  describe('Given a line on disk whose name and message each hold a TAB', () => {
    describe('When parsing its bytes and serializing the entry', () => {
      it('Then every field keeps its TAB and the line comes back byte-exactly', () => {
        // Arrange
        const original = bytesFrom(`${OID_A} ${OID_B} J\tX <a@x> 1716240000 +0000\ta  b\tc\n`);

        // Act
        const [entry] = parseReflogBytes(original, 40);
        const result = serializeReflogRewriteLineBytes(entry as ReflogEntry, 40);

        // Assert
        expect(entry?.identity.name).toBe('J\tX');
        expect(entry?.identity.email).toBe('a@x');
        expect(entry?.message).toBe('a  b\tc');
        expect(entry?.raw?.message).toEqual(bytesFrom('a  b\tc'));
        expect(result).toEqual(original);
      });
    });
  });

  describe('Given raw identity bytes no parsed line can give', () => {
    describe('When serializing', () => {
      it.each([
        { label: 'a TAB after the first closing bracket', identity: 'A <a>\t<b>' },
        { label: 'a TAB before a bracket that opens nothing', identity: 'A\t>b <a>' },
        { label: 'no closing bracket', identity: 'A <a' },
        { label: 'no opening bracket', identity: 'A a>' },
        { label: 'text after the closing bracket', identity: 'A <a> 7 +0100' },
      ])('Then $label is refused: the line would read back as other fields', ({ identity }) => {
        // Arrange
        const original = bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`);
        const [parsed] = parseReflogBytes(original, 40);
        const entry: ReflogEntry = {
          ...(parsed as ReflogEntry),
          raw: {
            identity: bytesFrom(identity),
            message: (parsed as ReflogEntry).raw?.message as Uint8Array,
          },
        };

        // Act & Assert
        expectInvalidReflogEntry(
          () => serializeReflogRewriteLineBytes(entry, 40),
          'invalid identity',
        );
      });
    });
  });

  describe('Given an accepted line whose identity spacing is non-canonical', () => {
    describe('When the rewrite re-serializes it', () => {
      it('Then the separator spacing collapses to canonical single spaces — only identity and message PAYLOAD bytes are verbatim', () => {
        // Arrange — two spaces between `>` and the timestamp: tsgit keeps
        // the line (a recorded divergence: git skips it), and  the rewrite
        // re-emits recomputed ` <timestamp> <zone>` separators around the
        // verbatim identity payload.
        const original = bytesFrom(
          `${OID_A} ${OID_B} Ada <ada@example.com>  1716240000 +0000\tx\n`,
        );
        const [parsed] = parseReflogBytes(original, 40);

        // Act
        const result = serializeReflogRewriteLineBytes(parsed as ReflogEntry, 40);

        // Assert
        expect(result).toEqual(
          bytesFrom(`${OID_A} ${OID_B} Ada <ada@example.com> 1716240000 +0000\tx\n`),
        );
      });
    });
  });
});

describe('sanitizeReflogMessage', () => {
  describe('Given a message needing sanitization', () => {
    describe('When sanitizing', () => {
      it.each([
        {
          message: 'first\nsecond',
          expected: 'first second',
          label: 'an embedded LF becomes a space',
        },
        {
          message: 'first\rsecond',
          expected: 'first second',
          label: 'an embedded CR becomes a space',
        },
        {
          message: '  padded message  ',
          expected: 'padded message',
          label: 'leading and trailing whitespace is trimmed',
        },
        {
          message: 'before\r\nafter',
          expected: 'before after',
          label: 'a CRLF sequence collapses to a single space',
        },
        {
          message: ' \t\r\n',
          expected: '',
          label: 'a message of white space only becomes empty',
        },
        { message: 'a  b', expected: 'a b', label: 'a run of spaces becomes one space' },
        { message: 'a\tb', expected: 'a b', label: 'a tab becomes a space' },
        { message: '\u000Ba', expected: '\u000Ba', label: 'a leading vertical tab is kept' },
        { message: 'a\u000C', expected: 'a\u000C', label: 'a trailing form feed is kept' },
        { message: 'n\u00A0', expected: 'n\u00A0', label: 'a trailing U+00A0 is kept' },
        { message: 'i\u3000', expected: 'i\u3000', label: 'a trailing U+3000 is kept' },
        { message: '\uFEFFb', expected: '\uFEFFb', label: 'a leading U+FEFF is kept' },
      ])('Then $label', ({ message, expected }) => {
        // Arrange & Act
        const result = sanitizeReflogMessage(message);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});
