import { describe, expect, it } from 'vitest';

import { TsgitError } from '../../../../../src/domain/error.js';
import { ObjectId as OID } from '../../../../../src/domain/objects/object-id.js';
import { AGENT } from '../../../../../src/domain/protocol/capabilities.js';
import {
  decodePktStream,
  encodePktStream,
  type PktLine,
} from '../../../../../src/domain/protocol/pkt-line.js';
import { MAX_ADVERTISED_REFS } from '../../../../../src/domain/protocol/upload-pack.js';
import {
  buildLsRefsRequest,
  parseLsRefsResponse,
} from '../../../../../src/domain/protocol/v2/ls-refs.js';

const ENCODER = new TextEncoder();
const bytesOf = (s: string): Uint8Array => ENCODER.encode(s);

const OID1 = OID.from('1'.repeat(40));
const OID2 = OID.from('2'.repeat(40));
const OID3 = OID.from('3'.repeat(40));

async function* asyncOf<T>(items: ReadonlyArray<T>): AsyncIterable<T> {
  for (const i of items) yield i;
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of source) out.push(v);
  return out;
}

const decodeAll = (bytes: Uint8Array): Promise<PktLine[]> =>
  collect(decodePktStream(asyncOf([bytes]), { v2: true }));

const dataLine = (text: string): PktLine => ({ kind: 'data', payload: bytesOf(text) });

const responseBody = (lines: ReadonlyArray<string>): AsyncIterable<PktLine> =>
  decodePktStream(asyncOf([encodePktStream(lines.map(bytesOf))]), { v2: true });

describe('buildLsRefsRequest', () => {
  describe('Given symrefs, peel, and ref-prefixes', () => {
    describe('When buildLsRefsRequest builds the request', () => {
      it('Then it emits command=ls-refs, delim, symrefs, peel, and one ref-prefix line per prefix, flush', async () => {
        // Arrange & Act
        const bytes = buildLsRefsRequest({
          symrefs: true,
          peel: true,
          refPrefixes: ['HEAD', 'refs/heads/', 'refs/tags/'],
          objectFormat: 'sha1',
        });
        const lines = await decodeAll(bytes);

        // Assert
        expect(lines).toEqual([
          dataLine('command=ls-refs\n'),
          dataLine(`${AGENT}\n`),
          dataLine('object-format=sha1\n'),
          { kind: 'delim' },
          dataLine('symrefs\n'),
          dataLine('peel\n'),
          dataLine('ref-prefix HEAD\n'),
          dataLine('ref-prefix refs/heads/\n'),
          dataLine('ref-prefix refs/tags/\n'),
          { kind: 'flush' },
        ]);
      });
    });
  });

  describe('Given symrefs and peel both omitted and no ref-prefixes', () => {
    describe('When buildLsRefsRequest builds the request', () => {
      it('Then it emits only the command header, delim, and flush', async () => {
        // Arrange & Act
        const bytes = buildLsRefsRequest({ objectFormat: 'sha1' });
        const lines = await decodeAll(bytes);

        // Assert
        expect(lines).toEqual([
          dataLine('command=ls-refs\n'),
          dataLine(`${AGENT}\n`),
          dataLine('object-format=sha1\n'),
          { kind: 'delim' },
          { kind: 'flush' },
        ]);
      });
    });
  });
});

describe('parseLsRefsResponse', () => {
  describe('Given an ls-refs response with a symref-target HEAD', () => {
    describe('When parsed', () => {
      it('Then HEAD is a ref of its own carrying the oid on its line, and is the head', async () => {
        // Arrange
        const stream = responseBody([
          `${OID2} HEAD symref-target:refs/heads/main\n`,
          `${OID1} refs/heads/main\n`,
        ]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.head).toEqual({ name: 'HEAD', id: OID2 });
        expect(result.refs).toEqual([
          { name: 'HEAD', id: OID2 },
          { name: 'refs/heads/main', id: OID1 },
        ]);
      });

      it('Then capabilities carries the synthesized symref=HEAD:<target> entry', async () => {
        // Arrange
        const stream = responseBody([
          `${OID2} HEAD symref-target:refs/heads/main\n`,
          `${OID1} refs/heads/main\n`,
        ]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.capabilities).toEqual(['symref=HEAD:refs/heads/main']);
      });
    });
  });

  describe('Given an ls-refs response line that fails ref-line validation', () => {
    describe('When parsed', () => {
      it.each([
        {
          line: ' HEAD symref-target:refs/heads/main',
          // A leading space makes the first token the empty string. Git
          // requires an ls-refs line's first token to be a valid oid or
          // `unborn`; the symref branch previously skipped that check and
          // accepted it.
          label: 'it throws INVALID_REF_LINE — the symref branch must still validate the oid token',
        },
        {
          line: 'zzzz HEAD symref-target:refs/heads/main',
          // `zzzz` is neither a valid oid nor the `unborn` literal, so git
          // rejects the line; the symref branch previously accepted it and
          // advertised a bogus symref capability.
          label:
            'it throws INVALID_REF_LINE — a garbage first token is rejected on the symref branch',
        },
        {
          line: `${OID1} refs/tags/v1 peeled:nonsense`,
          // Only the line's first token is checked while the ref line is
          // split; the peeled oid is validated when the ref is appended.
          label: 'it throws INVALID_REF_LINE carrying the line (peeled attribute not an oid)',
        },
        {
          line: 'unborn refs/heads/main',
          // `unborn` is tolerated as a first token so the symref branch can
          // read it, but a line that never reaches that branch still has to
          // produce a real oid.
          label: 'it throws INVALID_REF_LINE — unborn is only meaningful on a symref line',
        },
        {
          line: 'not-an-oid refs/heads/main',
          label: 'it throws INVALID_REF_LINE carrying the line (malformed oid)',
        },
        {
          line: `zz${'3'.repeat(40)} refs/heads/main`,
          // An unanchored start would let the oid regex find a valid 40-hex
          // run starting after the "zz" prefix instead of rejecting the
          // token outright.
          label: 'it throws INVALID_REF_LINE — the oid check must anchor at the start',
        },
        {
          line: `${'3'.repeat(40)}zz refs/heads/main`,
          // An unanchored end would let the oid regex stop matching after
          // the first 40 hex chars instead of rejecting the trailing
          // garbage.
          label: 'it throws INVALID_REF_LINE — the oid check must anchor at the end',
        },
        {
          line: 'garbage',
          label: 'it throws INVALID_REF_LINE carrying the line (no space separator)',
        },
        {
          line: '1'.repeat(41),
          // 41 hex chars, no space at all. The first 40 chars alone would
          // pass the oid check, so only the `spaceIdx < 0` guard (not later
          // oid validation) can catch this malformed line.
          label:
            'it throws INVALID_REF_LINE via the missing-space guard rather than accepting a corrupted parse',
        },
        {
          line: `${OID1} `,
          label: 'it throws INVALID_REF_LINE carrying the line (empty ref name)',
        },
      ])('Then $label', async ({ line }) => {
        // Arrange
        const stream = responseBody([`${line}\n`]);

        // Act
        let caught: unknown;
        try {
          await parseLsRefsResponse(stream);
        } catch (e) {
          caught = e;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'INVALID_REF_LINE', line });
      });
    });
  });

  describe('Given an ls-refs response with a peeled tag', () => {
    describe('When parsed', () => {
      it('Then the tag ref carries its peeled oid', async () => {
        // Arrange
        const stream = responseBody([`${OID1} refs/tags/v1 peeled:${OID2}\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.refs.find((r) => r.name === 'refs/tags/v1')?.peeled).toBe(OID2);
      });
    });
  });

  describe('Given an oid token that is a valid 64-hex SHA-256-style id', () => {
    describe('When parsed', () => {
      it('Then it is accepted — the optional 24-hex-char suffix group must allow 64-char oids', async () => {
        // Arrange
        const oid64 = '3'.repeat(64);
        const stream = responseBody([`${oid64} refs/heads/main\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.refs).toEqual([{ name: 'refs/heads/main', id: OID.from(oid64) }]);
      });
    });
  });

  describe('Given an unborn HEAD symref-target whose branch does not exist yet', () => {
    describe('When parsed', () => {
      it('Then head is undefined and no HEAD ref is added', async () => {
        // Arrange
        const stream = responseBody(['unborn HEAD symref-target:refs/heads/main\n']);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.head).toBeUndefined();
        expect(result.refs).toEqual([]);
      });

      it('Then capabilities still carries the synthesized symref=HEAD:<target> entry (v1-ghost parity)', async () => {
        // Arrange — mirrors v1's own broken-symref ("ghost") behaviour: the
        // target branch not existing yet leaves `head` unresolved, but the
        // capability that names the tracked branch is advertised regardless,
        // so a client can still create the correctly-named local branch.
        const stream = responseBody(['unborn HEAD symref-target:refs/heads/main\n']);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.capabilities).toEqual(['symref=HEAD:refs/heads/main']);
      });
    });
  });

  describe('Given a detached HEAD line with no symref-target attribute', () => {
    describe('When parsed', () => {
      it('Then head is the direct HEAD ref and it is present in refs', async () => {
        // Arrange
        const stream = responseBody([`${OID3} HEAD\n`, `${OID1} refs/heads/main\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.head).toEqual({ name: 'HEAD', id: OID3 });
        expect(result.refs).toEqual([
          { name: 'HEAD', id: OID3 },
          { name: 'refs/heads/main', id: OID1 },
        ]);
      });

      it('Then capabilities stays empty', async () => {
        // Arrange
        const stream = responseBody([`${OID3} HEAD\n`, `${OID1} refs/heads/main\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.capabilities).toEqual([]);
      });
    });
  });

  describe('Given an ls-refs response with no capability line', () => {
    describe('When parsed', () => {
      it('Then capabilities is empty', async () => {
        // Arrange
        const stream = responseBody([`${OID1} refs/heads/main\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.capabilities).toEqual([]);
      });
    });
  });

  describe('Given a data line with no trailing newline', () => {
    describe('When parsed', () => {
      it('Then the line is still parsed as a ref', async () => {
        // Arrange
        const stream = responseBody([`${OID1} refs/heads/main`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.refs).toEqual([{ name: 'refs/heads/main', id: OID1 }]);
      });
    });
  });

  describe('Given a symref-target line for a ref other than HEAD', () => {
    describe('When parsed', () => {
      it('Then the symref is listed as a ref with its own oid and no head is set', async () => {
        // Arrange
        const stream = responseBody([
          `${OID2} refs/remotes/origin/HEAD symref-target:refs/heads/main\n`,
          `${OID1} refs/heads/main\n`,
        ]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.refs).toEqual([
          { name: 'refs/remotes/origin/HEAD', id: OID2 },
          { name: 'refs/heads/main', id: OID1 },
        ]);
        expect(result.head).toBeUndefined();
        expect(result.capabilities).toEqual([]);
      });
    });
  });

  describe('Given a symref-target HEAD followed by a second HEAD line without attributes', () => {
    describe('When parsed', () => {
      it('Then the head symref is the first HEAD line one', async () => {
        // Arrange
        const stream = responseBody([
          `${OID2} HEAD symref-target:refs/heads/main\n`,
          `${OID1} HEAD\n`,
        ]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.capabilities).toEqual(['symref=HEAD:refs/heads/main']);
      });
    });
  });

  describe('Given a ref name that itself begins with the symref-target prefix and carries no attrs', () => {
    describe('When parsed', () => {
      it('Then the ref is still added — the bare name is never treated as its own attribute', async () => {
        // Arrange — there is no space after the name, so the attrs slice
        // must stay []; re-including the name itself would let it match its
        // own "symref-target:" prefix and get silently dropped instead.
        const stream = responseBody([`${OID1} symref-target:sneaky\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.refs).toEqual([{ name: 'symref-target:sneaky', id: OID1 }]);
      });
    });
  });

  describe('Given a ref name that begins with the symref-target prefix and carries a genuine trailing peeled attribute', () => {
    describe('When parsed', () => {
      it('Then the trailing attrs are sliced away from the name — the peeled oid is captured, not a bogus symref-target', async () => {
        // Arrange — there is a genuine attrs section this time. Dropping the
        // slice that removes the name from the attrs list would re-include
        // the name, letting its own "symref-target:" prefix match first and
        // swallow the ref before the real peeled attribute is even read.
        const stream = responseBody([`${OID1} symref-target:sneaky peeled:${OID2}\n`]);

        // Act
        const result = await parseLsRefsResponse(stream);

        // Assert
        expect(result.refs).toEqual([{ name: 'symref-target:sneaky', id: OID1, peeled: OID2 }]);
      });
    });
  });
});

describe('parseLsRefsResponse — advertised-refs cap', () => {
  describe('Given a response exceeding MAX_ADVERTISED_REFS', () => {
    describe('When parsed', () => {
      it('Then throws TOO_MANY_ADVERTISED_REFS before allocating beyond the cap', async () => {
        // Arrange — synthesize a PktLine async iterable directly so we don't
        // have to build MAX_ADVERTISED_REFS+1 raw bytes (that would balloon the
        // test). The parser consumes pkt-lines, not bytes, so an in-process
        // generator is the cheapest fixture.
        const overage = MAX_ADVERTISED_REFS + 1;
        async function* pkts(): AsyncIterable<PktLine> {
          for (let i = 0; i < overage; i += 1) {
            const padded = i.toString(16).padStart(40, '0');
            yield dataLine(`${padded} refs/heads/b${i}\n`);
          }
          yield { kind: 'flush' };
        }

        // Act
        let caught: unknown;
        try {
          await parseLsRefsResponse(pkts());
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as {
          readonly code: string;
          readonly count?: number;
          readonly limit?: number;
        };
        expect(data.code).toBe('TOO_MANY_ADVERTISED_REFS');
        expect(data.limit).toBe(MAX_ADVERTISED_REFS);
        expect(data.count).toBe(overage);
      }, 30_000);
    });
  });

  describe('Given a response with exactly MAX_ADVERTISED_REFS refs', () => {
    describe('When parsed', () => {
      it('Then it resolves with refs.length === MAX_ADVERTISED_REFS', async () => {
        // Arrange
        async function* pkts(): AsyncIterable<PktLine> {
          for (let i = 0; i < MAX_ADVERTISED_REFS; i += 1) {
            const padded = i.toString(16).padStart(40, '0');
            yield dataLine(`${padded} refs/heads/b${i}\n`);
          }
          yield { kind: 'flush' };
        }

        // Act
        const result = await parseLsRefsResponse(pkts());

        // Assert
        expect(result.refs.length).toBe(MAX_ADVERTISED_REFS);
      }, 30_000);
    });
  });
});

describe('parseLsRefsResponse — the remote error packet', () => {
  describe('Given an ls-refs response replaced by an ERR packet', () => {
    describe('When parsed', () => {
      it('Then the remote message is surfaced', async () => {
        // Arrange
        let captured: unknown;

        // Act
        try {
          await parseLsRefsResponse(responseBody(['ERR upload-pack: ls-refs denied\n']));
        } catch (error) {
          captured = error;
        }

        // Assert
        expect(captured).toBeInstanceOf(TsgitError);
        expect((captured as TsgitError).data).toEqual({
          code: 'REMOTE_ERROR',
          message: 'upload-pack: ls-refs denied',
        });
      });
    });
  });
});

describe('ls-refs names that hold a byte that is not UTF-8', () => {
  const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

  describe('Given a ref prefix holding an escaped byte', () => {
    describe('When buildLsRefsRequest', () => {
      it('Then the ref-prefix line holds that byte', async () => {
        // Arrange
        const sut = buildLsRefsRequest;

        // Act
        const result = await decodeAll(
          sut({ refPrefixes: ['refs/heads/caf\uDCE9'], objectFormat: 'sha1' }),
        );

        // Assert
        expect(result).toContainEqual({
          kind: 'data',
          payload: latin1('ref-prefix refs/heads/caf\xe9\n'),
        });
      });
    });
  });

  describe('Given a response line with a raw name and a raw symref target', () => {
    describe('When parseLsRefsResponse', () => {
      it('Then both keep their bytes as escapes', async () => {
        // Arrange
        const source = asyncOf<PktLine>([
          {
            kind: 'data',
            payload: latin1(`${OID1} HEAD symref-target:refs/heads/caf\xe9\n`),
          },
          { kind: 'data', payload: latin1(`${OID1} refs/heads/caf\xe8\n`) },
          { kind: 'data', payload: latin1(`${OID2} refs/heads/caf\xe9\n`) },
          { kind: 'flush' },
        ]);
        const sut = parseLsRefsResponse;

        // Act
        const result = await sut(source);

        // Assert
        expect(result.capabilities).toEqual(['symref=HEAD:refs/heads/caf\uDCE9']);
        expect(result.refs.map((ref) => ref.name)).toEqual([
          'HEAD',
          'refs/heads/caf\uDCE8',
          'refs/heads/caf\uDCE9',
        ]);
      });
    });
  });
});
