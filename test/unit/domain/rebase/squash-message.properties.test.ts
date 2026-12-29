import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stripspace } from '../../../../src/domain/objects/commit-message.js';
import { buildCombinedMessage, firstCommitMessage } from '../../../../src/domain/rebase/index.js';
import { arbSubject } from './arbitraries.js';

const COMMENTED_WORDS = ['squash!', 'fixup!', 'amend!'] as const;
const join = (parts: ReadonlyArray<string>): string => parts.join('');
const cleaned = (template: string): string => stripspace(template.replace(/^#.*\n/gm, ''));

describe('rebase squash combined-message properties', () => {
  describe('Given an arbitrary list of >=2 kept messages, When built into the template', () => {
    it('Then the header counts them and one numbered sub-header exists per later message', () => {
      // Arrange + Act + Assert
      fc.assert(
        fc.property(fc.array(arbSubject(), { minLength: 2, maxLength: 8 }), (messages) => {
          const result = buildCombinedMessage(messages.map((message) => ({ message })));
          const n = messages.length;
          expect(result.startsWith(`# This is a combination of ${n} commits.\n`)).toBe(true);
          const numbered = result
            .split('\n')
            .filter((line) => /^# This is the commit message #\d+:$/.test(line));
          expect(numbered).toHaveLength(n - 1);
          expect(result).toContain('# This is the 1st commit message:\n');
        }),
        { numRuns: 200 },
      );
    });
  });

  describe('Given an arbitrary list of messages, When the template is read back', () => {
    it('Then the first commit message is the base, whatever follows it', () => {
      // Arrange + Act + Assert
      fc.assert(
        fc.property(
          fc.tuple(fc.constantFrom('', ...COMMENTED_WORDS), arbSubject()).map(join),
          fc.array(fc.tuple(arbSubject(), fc.boolean()), { maxLength: 6 }),
          (base, rest) => {
            const template = buildCombinedMessage([
              { message: base },
              ...rest.map(([message, skip]) => ({ message, skip })),
            ]);
            expect(firstCommitMessage(template)).toBe(`${base.trim() === '' ? '' : base}\n`);
          },
        ),
        { numRuns: 200 },
      );
    });
  });
  describe('Given a kept message under a squash!, fixup! or amend! subject, When the template is cleaned', () => {
    it('Then the text is that of the group whose member never had the subject', () => {
      // Arrange
      const arbSubjectLines = fc.array(
        arbSubject().filter((line) => line.trim() !== ''),
        { maxLength: 3 },
      );

      // Act + Assert
      fc.assert(
        fc.property(
          fc.constantFrom(...COMMENTED_WORDS),
          arbSubjectLines,
          arbSubject(),
          (word, lines, body) => {
            const subject = [`${word} one`, ...lines].join('\n');
            const titled = buildCombinedMessage([
              { message: 'base' },
              { message: `${subject}\n\n${body}\n` },
            ]);
            const untitled = buildCombinedMessage([{ message: 'base' }, { message: body }]);
            expect(cleaned(titled)).toBe(cleaned(untitled));
          },
        ),
        { numRuns: 200 },
      );
    });
  });
});
