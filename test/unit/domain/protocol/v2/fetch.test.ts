import { describe, expect, it } from 'vitest';

import { TsgitError } from '../../../../../src/domain/error.js';
import { ObjectId as OID } from '../../../../../src/domain/objects/object-id.js';
import { AGENT } from '../../../../../src/domain/protocol/capabilities.js';
import { decodePktStream, type PktLine } from '../../../../../src/domain/protocol/pkt-line.js';
import { MAX_ADVERTISED_REFS } from '../../../../../src/domain/protocol/upload-pack.js';
import {
  buildV2FetchRequest,
  parseV2FetchResponse,
} from '../../../../../src/domain/protocol/v2/fetch.js';

const ENCODER = new TextEncoder();
const bytesOf = (s: string): Uint8Array => ENCODER.encode(s);

const OID1 = OID.from('1'.repeat(40));
const OID2 = OID.from('2'.repeat(40));
const OID3 = OID.from('3'.repeat(40));
const OID4 = OID.from('4'.repeat(40));

const DELIM = bytesOf('0001');
const FLUSH = bytesOf('0000');

function concatBytes(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function pktBytes(text: string): Uint8Array {
  const total = bytesOf(text).byteLength + 4;
  return bytesOf(total.toString(16).padStart(4, '0') + text);
}

async function* asyncOf(chunks: ReadonlyArray<Uint8Array>): AsyncIterable<Uint8Array> {
  for (const c of chunks) yield c;
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of source) out.push(v);
  return out;
}

const decodeAll = (bytes: Uint8Array): Promise<PktLine[]> =>
  collect(decodePktStream(asyncOf([bytes]), { v2: true }));

const dataLine = (text: string): PktLine => ({ kind: 'data', payload: bytesOf(text) });

const responseStream = (bytes: Uint8Array): AsyncIterable<PktLine> =>
  decodePktStream(asyncOf([bytes]), { v2: true });

describe('buildV2FetchRequest', () => {
  describe('Given wants, haves, args, and done', () => {
    describe('When buildV2FetchRequest builds the request', () => {
      it('Then it emits command=fetch, delim, ofs-delta, include-tag, want lines, have lines, done, flush — and no thin-pack/no-progress', async () => {
        // Arrange & Act
        const bytes = buildV2FetchRequest({
          wants: [OID1, OID2],
          haves: [OID3],
          args: ['ofs-delta', 'include-tag'],
          done: true,
          objectFormat: 'sha1',
        });
        const lines = await decodeAll(bytes);

        // Assert
        expect(lines).toEqual([
          dataLine('command=fetch\n'),
          dataLine(`${AGENT}\n`),
          dataLine('object-format=sha1\n'),
          { kind: 'delim' },
          dataLine('ofs-delta\n'),
          dataLine('include-tag\n'),
          dataLine(`want ${OID1}\n`),
          dataLine(`want ${OID2}\n`),
          dataLine(`have ${OID3}\n`),
          dataLine('done\n'),
          { kind: 'flush' },
        ]);
        expect(lines).not.toContainEqual(dataLine('thin-pack\n'));
        expect(lines).not.toContainEqual(dataLine('no-progress\n'));
      });
    });
  });

  describe('Given wants only, with haves, args, and done all omitted', () => {
    describe('When buildV2FetchRequest builds the request', () => {
      it('Then it emits only the command header, delim, want lines, and flush', async () => {
        // Arrange & Act
        const bytes = buildV2FetchRequest({ wants: [OID1], haves: [], objectFormat: 'sha1' });
        const lines = await decodeAll(bytes);

        // Assert
        expect(lines).toEqual([
          dataLine('command=fetch\n'),
          dataLine(`${AGENT}\n`),
          dataLine('object-format=sha1\n'),
          { kind: 'delim' },
          dataLine(`want ${OID1}\n`),
          { kind: 'flush' },
        ]);
      });
    });
  });
});

describe('parseV2FetchResponse', () => {
  describe('Given a response with an acknowledgments section then a packfile section', () => {
    describe('When parseV2FetchResponse parses it', () => {
      it('Then acks/ready are populated and packBody yields the pack bytes', async () => {
        // Arrange
        const stream = responseStream(
          concatBytes(
            pktBytes('acknowledgments\n'),
            pktBytes(`ACK ${OID1}\n`),
            pktBytes('ready\n'),
            DELIM,
            pktBytes('packfile\n'),
            pktBytes('\x01PACK-DATA'),
            FLUSH,
          ),
        );

        // Act
        const result = await parseV2FetchResponse(stream);
        const packChunks = await collect(result.packBody);

        // Assert
        expect(result.acks).toEqual([{ id: OID1, status: 'ack' }]);
        expect(result.ready).toBe(true);
        expect(result.nak).toBe(false);
        expect(packChunks).toEqual([bytesOf('PACK-DATA')]);
      });
    });
  });

  describe('Given a post-"done" response that opens directly with a packfile section', () => {
    describe('When parsed', () => {
      it('Then packBody yields the pack and acks is empty', async () => {
        // Arrange
        const stream = responseStream(
          concatBytes(pktBytes('packfile\n'), pktBytes('\x01PACK-DATA'), FLUSH),
        );

        // Act
        const result = await parseV2FetchResponse(stream);
        const packChunks = await collect(result.packBody);

        // Assert
        expect(result.acks).toEqual([]);
        expect(result.ready).toBe(false);
        expect(packChunks).toEqual([bytesOf('PACK-DATA')]);
      });
    });
  });

  describe('Given a response carrying a shallow-info section', () => {
    describe('When parsed', () => {
      it('Then shallow and unshallow oids are captured', async () => {
        // Arrange
        const stream = responseStream(
          concatBytes(
            pktBytes('shallow-info\n'),
            pktBytes(`shallow ${OID1}\n`),
            pktBytes(`unshallow ${OID2}\n`),
            DELIM,
            pktBytes('packfile\n'),
            pktBytes('\x01PACK-DATA'),
            FLUSH,
          ),
        );

        // Act
        const result = await parseV2FetchResponse(stream);

        // Assert
        expect(result.shallow).toEqual([OID1]);
        expect(result.unshallow).toEqual([OID2]);
      });
    });
  });

  describe('Given a response carrying a NAK in acknowledgments', () => {
    describe('When parsed', () => {
      it('Then nak is true and ready is false', async () => {
        // Arrange
        const stream = responseStream(
          concatBytes(pktBytes('acknowledgments\n'), pktBytes('NAK\n'), FLUSH),
        );

        // Act
        const result = await parseV2FetchResponse(stream);
        const packChunks = await collect(result.packBody);

        // Assert
        expect(result.nak).toBe(true);
        expect(result.ready).toBe(false);
        expect(packChunks).toEqual([]);
      });
    });
  });

  describe('Given a response carrying a wanted-refs section', () => {
    describe('When parsed', () => {
      it('Then wantedRefs captures the oid/name pairs', async () => {
        // Arrange
        const stream = responseStream(
          concatBytes(
            pktBytes('wanted-refs\n'),
            pktBytes(`${OID3} refs/heads/main\n`),
            pktBytes(`${OID4} refs/heads/feature\n`),
            DELIM,
            pktBytes('packfile\n'),
            pktBytes('\x01PACK-DATA'),
            FLUSH,
          ),
        );

        // Act
        const result = await parseV2FetchResponse(stream);

        // Assert
        expect(result.wantedRefs).toEqual([
          { id: OID3, name: 'refs/heads/main' },
          { id: OID4, name: 'refs/heads/feature' },
        ]);
      });
    });
  });

  describe('Given a wanted-refs line whose name carries an embedded newline', () => {
    describe('When parsed', () => {
      it('Then it strips only the trailing newline, preserving the embedded one', async () => {
        // Arrange — the trailing-newline strip must anchor to the end (`$`);
        // an unanchored strip would remove the first `\n` it finds instead,
        // corrupting an embedded newline while leaving the real trailing one.
        const stream = responseStream(
          concatBytes(pktBytes('wanted-refs\n'), pktBytes(`${OID3} refs/heads/wei\nrd\n`), FLUSH),
        );

        // Act
        const result = await parseV2FetchResponse(stream);

        // Assert
        expect(result.wantedRefs).toEqual([{ id: OID3, name: 'refs/heads/wei\nrd' }]);
      });
    });
  });
});

describe('parseV2FetchResponse — section entry cap', () => {
  describe('Given a section exceeding the cap', () => {
    describe('When parsed', () => {
      it.each([
        {
          section: 'acknowledgments',
          buildLine: (padded: string, _i: number) => `ACK ${padded}\n`,
        },
        {
          section: 'shallow-info',
          buildLine: (padded: string, _i: number) => `shallow ${padded}\n`,
        },
        {
          section: 'wanted-refs',
          buildLine: (padded: string, i: number) => `${padded} refs/heads/b${i}\n`,
        },
      ])(
        'Then throws TOO_MANY_SECTION_ENTRIES for the $section section',
        async ({ section, buildLine }) => {
          // Arrange — synthesize PktLines directly rather than building
          // MAX_ADVERTISED_REFS+1 raw bytes (that would balloon the test).
          const overage = MAX_ADVERTISED_REFS + 1;
          async function* pkts(): AsyncIterable<PktLine> {
            yield dataLine(`${section}\n`);
            for (let i = 0; i < overage; i += 1) {
              const padded = i.toString(16).padStart(40, '0');
              yield dataLine(buildLine(padded, i));
            }
            yield { kind: 'flush' };
          }

          // Act
          let caught: unknown;
          try {
            await parseV2FetchResponse(pkts());
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          const data = (caught as TsgitError).data as {
            readonly code: string;
            readonly section?: string;
            readonly count?: number;
            readonly limit?: number;
          };
          expect(data.code).toBe('TOO_MANY_SECTION_ENTRIES');
          expect(data.section).toBe(section);
          expect(data.limit).toBe(MAX_ADVERTISED_REFS);
          expect(data.count).toBe(overage);
        },
        30_000,
      );
    });
  });
});

describe('v2 fetch response text that holds a byte that is not UTF-8', () => {
  const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
  const sectionOf = (header: string, line: string): AsyncIterable<PktLine> =>
    asyncPkts([
      { kind: 'data', payload: latin1(header) },
      { kind: 'data', payload: latin1(line) },
      { kind: 'flush' },
    ]);
  async function* asyncPkts(pkts: ReadonlyArray<PktLine>): AsyncIterable<PktLine> {
    for (const pkt of pkts) yield pkt;
  }
  const dataOf = async (action: () => Promise<unknown>): Promise<unknown> => {
    try {
      await action();
    } catch (error) {
      return (error as TsgitError).data;
    }
    expect.unreachable();
  };

  describe('Given a wanted-refs line with a raw name', () => {
    describe('When parseV2FetchResponse', () => {
      it('Then the name keeps its byte as an escape', async () => {
        // Arrange
        const source = sectionOf('wanted-refs\n', `${OID1} refs/heads/caf\xe9\n`);
        const sut = parseV2FetchResponse;

        // Act
        const result = await sut(source);

        // Assert
        expect(result.wantedRefs).toEqual([{ id: OID1, name: 'refs/heads/caf\uDCE9' }]);
      });
    });
  });

  describe('Given an acknowledgments line whose status holds a raw byte', () => {
    describe('When parseV2FetchResponse', () => {
      it('Then the refused status keeps its byte as an escape', async () => {
        // Arrange
        const source = sectionOf('acknowledgments\n', `ACK ${OID1} caf\xe9\n`);
        const sut = parseV2FetchResponse;

        // Act
        const result = await dataOf(() => sut(source));

        // Assert
        expect(result).toEqual({ code: 'UNKNOWN_ACK_STATUS', value: 'caf\uDCE9' });
      });
    });
  });

  describe('Given a shallow-info line that holds a raw byte', () => {
    describe('When parseV2FetchResponse', () => {
      it('Then the refused line keeps its byte as an escape', async () => {
        // Arrange
        const source = sectionOf('shallow-info\n', 'shallow caf\xe9\n');
        const sut = parseV2FetchResponse;

        // Act
        const result = await dataOf(() => sut(source));

        // Assert
        expect(result).toEqual({ code: 'INVALID_REF_LINE', line: 'shallow caf\uDCE9' });
      });
    });
  });
});
