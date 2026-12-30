import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  foldSubject,
  replaySubject,
  skipLeadingBlankLines,
  stripspace,
  subjectLine,
} from '../../../../src/domain/objects/commit-message.js';
import { arbCommitMessage, arbNonBlankLine } from './arbitraries.js';

const TRAILING_ASCII_WHITESPACE = /[ \t\v\f\r]$/;

/** A clean linear in its size takes a few milliseconds here, a quadratic one tens of seconds. */
const LINEAR_BOUND_MS = 5_000;
const LONG_RUN = { min: 250_000, max: 300_000 } as const;

const arbInnerBlankRun = (): fc.Arbitrary<string> =>
  fc
    .tuple(fc.constantFrom(' ', '\t', '\v', '\f', '\r', ' \t', '\r '), fc.integer(LONG_RUN))
    .map(([unit, length]) => unit.repeat(Math.ceil(length / unit.length)));

const millisecondsOf = (run: () => unknown): number => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

describe('stripspace properties', () => {
  describe('Given an arbitrary commit message', () => {
    describe('When stripspace runs twice', () => {
      it('Then the second pass is a no-op (idempotent)', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            const once = stripspace(message);
            expect(stripspace(once)).toBe(once);
          }),
          { numRuns: 200 },
        );
      });
    });

    describe('When stripspace runs', () => {
      it('Then the result is empty or a single-newline-terminated, blank-normalized body', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            const result = stripspace(message);
            if (result === '') return;
            // Ends with exactly one trailing newline.
            expect(result.endsWith('\n')).toBe(true);
            expect(result.endsWith('\n\n')).toBe(false);
            // No leading blank line.
            expect(result.startsWith('\n')).toBe(false);
            // No run of two or more consecutive blank lines.
            expect(result.includes('\n\n\n')).toBe(false);
            // No line carries trailing ASCII whitespace.
            for (const line of result.split('\n')) {
              expect(TRAILING_ASCII_WHITESPACE.test(line)).toBe(false);
            }
          }),
          { numRuns: 100 },
        );
      });

      it('Then it never throws', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            expect(() => stripspace(message)).not.toThrow();
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});

describe('subjectLine properties', () => {
  describe('Given an arbitrary commit message', () => {
    describe('When subjectLine runs twice', () => {
      it('Then the second pass is a no-op (idempotent)', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            const once = subjectLine(message);
            expect(subjectLine(once)).toBe(once);
          }),
          { numRuns: 200 },
        );
      });
    });

    describe('When subjectLine runs', () => {
      it('Then the result never contains a newline', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            expect(subjectLine(message).includes('\n')).toBe(false);
          }),
          { numRuns: 200 },
        );
      });

      it('Then the result is a prefix of the message', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            expect(message.startsWith(subjectLine(message))).toBe(true);
          }),
          { numRuns: 200 },
        );
      });
    });
  });

  describe('Given an arbitrary newline-free message', () => {
    describe('When subjectLine runs', () => {
      it('Then the message is returned verbatim', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(
            fc.string().filter((s) => !s.includes('\n')),
            (message) => {
              expect(subjectLine(message)).toBe(message);
            },
          ),
          { numRuns: 200 },
        );
      });
    });
  });
});

describe('foldSubject properties', () => {
  describe('Given an arbitrary commit message', () => {
    describe('When foldSubject runs twice', () => {
      it('Then the second pass is a no-op (idempotent)', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            const once = foldSubject(message);
            expect(foldSubject(once)).toBe(once);
          }),
          { numRuns: 200 },
        );
      });
    });

    describe('When foldSubject runs', () => {
      it('Then the result never contains a newline', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            expect(foldSubject(message).includes('\n')).toBe(false);
          }),
          { numRuns: 200 },
        );
      });

      it('Then it never throws', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            expect(() => foldSubject(message)).not.toThrow();
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given a non-blank subject and an arbitrary body', () => {
    describe('When foldSubject runs', () => {
      it('Then everything past the first blank line is ignored', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbNonBlankLine(), arbCommitMessage(), (subject, body) => {
            expect(foldSubject(`${subject}\n\n${body}`)).toBe(foldSubject(subject));
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});

describe('skipLeadingBlankLines properties', () => {
  describe('Given an arbitrary commit message', () => {
    describe('When its leading blank lines are skipped', () => {
      it('Then only whole lines of whitespace go, and a second pass drops nothing', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            const result = skipLeadingBlankLines(message);
            const dropped = message.slice(0, message.length - result.length);
            expect(dropped + result).toBe(message);
            expect(dropped).toMatch(/^[ \t\r\n]*$/);
            expect(result === '' || dropped === '' || dropped.endsWith('\n')).toBe(true);
            expect(skipLeadingBlankLines(result)).toBe(result);
          }),
          { numRuns: 200 },
        );
      });
    });

    describe('When its replay subject is read', () => {
      it('Then it is one line, blank only when the whole message is', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbCommitMessage(), (message) => {
            const result = replaySubject(message);
            expect(result).not.toContain('\n');
            expect(/^[ \t\r]*$/.test(result)).toBe(/^[ \t\r\n]*$/.test(message));
          }),
          { numRuns: 200 },
        );
      });
    });
  });
});

describe('cleaning time', () => {
  describe.each([
    { name: 'stripspace', sut: stripspace, ending: '\n' },
    { name: 'foldSubject', sut: foldSubject, ending: '' },
  ])(
    'Given a line that holds a long run of blanks before its last character',
    ({ name, sut, ending }) => {
      describe(`When ${name} runs`, () => {
        it('Then it keeps the run, drops the same run at the end and takes time linear in the size', () => {
          // Arrange + Act + Assert
          fc.assert(
            fc.property(arbInnerBlankRun(), (blanks) => {
              const line = `a${blanks}b`;
              const elapsed = millisecondsOf(() => sut(line));
              expect(elapsed).toBeLessThan(LINEAR_BOUND_MS);
              expect(sut(`${line}${blanks}`) === `${line}${ending}`).toBe(true);
            }),
            { numRuns: 5, seed: 20, endOnFailure: true },
          );
        });
      });
    },
  );
});
