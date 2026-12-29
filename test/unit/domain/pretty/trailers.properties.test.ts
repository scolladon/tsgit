import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  aboveCutLine,
  cutLine,
  DEFAULT_TRAILER_OPTIONS,
  formatTrailers,
  hasTrailerBlock,
} from '../../../../src/domain/pretty/trailers.js';

const NUM_RUNS = 200;
const BLOCK_NUM_RUNS = 100;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const subjectArb = fc.stringMatching(/^[A-Za-z][A-Za-z ]{0,20}$/);
const bodyArb = fc.option(fc.stringMatching(/^[A-Za-z][A-Za-z .]{0,30}$/), { nil: undefined });
const keyArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9-]{0,10}$/);
const valueArb = fc.stringMatching(/^[A-Za-z0-9]([A-Za-z0-9 ]{0,12}[A-Za-z0-9])?$/);
const trailersArb = fc.array(fc.tuple(keyArb, valueArb), { minLength: 1, maxLength: 6 });
const hexArb = fc.stringMatching(/^[0-9a-f]{40}$/);
const trailerParagraphArb = trailersArb.map((trailers) =>
  trailers.map(([key, value]) => `${key}: ${value}\n`).join(''),
);
/** No cut line, comment or `Conflicts:` list: those move the end of what git reads. */
const paragraphArb = fc.oneof(
  bodyArb.filter((body) => body !== undefined).map((body) => `${body}\n`),
  trailerParagraphArb,
);
const titledMessageArb = fc
  .tuple(subjectArb, fc.array(paragraphArb, { maxLength: 3 }), fc.constantFrom('', '\n', '\n\n'))
  .map(([subject, paragraphs, tail]) => `${[`${subject}\n`, ...paragraphs].join('\n')}${tail}`);

/** What `-x` writes under `message`. */
const withFooter = (message: string, source: string): string => {
  const text = message.endsWith('\n') ? message : `${message}\n`;
  const gap = hasTrailerBlock(text) ? '' : '\n';
  return `${text}${gap}(cherry picked from commit ${source})\n`;
};

describe('Given a message ending in generated trailers, When formatting with only', () => {
  it('Then every trailer comes back, one per line, in order', () => {
    fc.assert(
      fc.property(subjectArb, bodyArb, trailersArb, (subject, body, trailers) => {
        // Arrange
        const lines = trailers.map(([key, value]) => `${key}: ${value}\n`);
        const paragraphs = [subject, ...(body === undefined ? [] : [body]), lines.join('')];
        const message = encode(paragraphs.join('\n\n'));
        const sut = formatTrailers;

        // Act
        const result = sut(message, { ...DEFAULT_TRAILER_OPTIONS, onlyTrailers: true });

        // Assert
        expect(decode(result)).toBe(lines.join(''));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('Given a title and a paragraph of trailers, When asked for a trailer block', () => {
  it('Then there is one', () => {
    fc.assert(
      fc.property(subjectArb, trailerParagraphArb, (subject, trailers) => {
        // Arrange
        const sut = hasTrailerBlock;

        // Act
        const result = sut(`${subject}\n\n${trailers}`);

        // Assert
        expect(result).toBe(true);
      }),
      { numRuns: BLOCK_NUM_RUNS },
    );
  });
});

describe('Given a title alone, When asked for a trailer block', () => {
  it('Then there is none', () => {
    fc.assert(
      fc.property(subjectArb, (subject) => {
        // Arrange
        const sut = hasTrailerBlock;

        // Act
        const result = sut(`${subject}\n`);

        // Assert
        expect(result).toBe(false);
      }),
      { numRuns: BLOCK_NUM_RUNS },
    );
  });
});

describe('Given a titled message that received a -x footer, When asked for a trailer block', () => {
  it('Then there is one, so a second footer joins it', () => {
    fc.assert(
      fc.property(titledMessageArb, hexArb, (message, source) => {
        // Arrange
        const draft = withFooter(message, source);
        const sut = hasTrailerBlock;

        // Act
        const result = sut(draft);

        // Assert
        expect(result).toBe(true);
      }),
      { numRuns: BLOCK_NUM_RUNS },
    );
  });
});

describe('Given lines with cut lines among them, When the text above the first one is taken', () => {
  it('Then it is the lines before the first cut line', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('#', ';', '//'),
        fc.array(fc.constantFrom('text\n', '\n', '# note\n', 'CUT', ' >8 \n'), { maxLength: 8 }),
        (comment, tokens) => {
          // Arrange
          const lines = tokens.map((token) => (token === 'CUT' ? cutLine(comment) : token));
          const firstCut = tokens.indexOf('CUT');
          const kept = firstCut === -1 ? lines : lines.slice(0, firstCut);
          const sut = aboveCutLine;

          // Act
          const result = sut(lines.join(''), comment);

          // Assert
          expect(result).toBe(kept.join(''));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
