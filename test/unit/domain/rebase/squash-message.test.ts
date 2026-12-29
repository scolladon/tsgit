import { describe, expect, it } from 'vitest';
import { buildCombinedMessage, firstCommitMessage } from '../../../../src/domain/rebase/index.js';

const keep = (message: string) => ({ message });
const skip = (message: string) => ({ message, skip: true });

describe('rebase squash combined-message builder', () => {
  describe('Given buildCombinedMessage', () => {
    describe('When given a mix of kept and/or skipped messages', () => {
      it.each([
        {
          label: 'emits git 2.54 combination template (`1st` then `#2`) for two kept messages',
          messages: [keep('t2 subject'), keep('t3 subject')],
          // byte-faithful to git (verified `od -c`)
          expected:
            '# This is a combination of 2 commits.\n' +
            '# This is the 1st commit message:\n' +
            '\n' +
            't2 subject\n' +
            '\n' +
            '# This is the commit message #2:\n' +
            '\n' +
            't3 subject\n',
        },
        {
          label: 'numbers the third block `#3` for three kept messages',
          messages: [keep('t1 subject'), keep('t2 subject'), keep('t3 subject')],
          expected:
            '# This is a combination of 3 commits.\n' +
            '# This is the 1st commit message:\n' +
            '\n' +
            't1 subject\n' +
            '\n' +
            '# This is the commit message #2:\n' +
            '\n' +
            't2 subject\n' +
            '\n' +
            '# This is the commit message #3:\n' +
            '\n' +
            't3 subject\n',
        },
        {
          label: 'comments out a fixup body under a `will be skipped` header',
          messages: [keep('t1 subject'), keep('t2 subject'), skip('t3 subject')],
          // byte-faithful to git (verified `od -c`)
          expected:
            '# This is a combination of 3 commits.\n' +
            '# This is the 1st commit message:\n' +
            '\n' +
            't1 subject\n' +
            '\n' +
            '# This is the commit message #2:\n' +
            '\n' +
            't2 subject\n' +
            '\n' +
            '# The commit message #3 will be skipped:\n' +
            '\n' +
            '# t3 subject\n',
        },
        {
          label: 'uses the singular header and only the first block for a single message',
          messages: [keep('solo')],
          expected:
            '# This is a combination of 1 commit.\n# This is the 1st commit message:\n\nsolo\n',
        },
        {
          label: 'strips every trailing newline down to the single separator',
          messages: [keep('a\n\n'), keep('b\n\n\n')],
          expected:
            '# This is a combination of 2 commits.\n' +
            '# This is the 1st commit message:\n' +
            '\n' +
            'a\n' +
            '\n' +
            '# This is the commit message #2:\n' +
            '\n' +
            'b\n',
        },
        {
          label: 'comments every body line of a skipped multi-line message',
          messages: [keep('base'), skip('subject\n\nbody')],
          expected:
            '# This is a combination of 2 commits.\n' +
            '# This is the 1st commit message:\n' +
            '\n' +
            'base\n' +
            '\n' +
            '# The commit message #2 will be skipped:\n' +
            '\n' +
            '# subject\n' +
            '#\n' +
            '# body\n',
        },
        {
          label: 'preserves the internal body lines of a kept multi-line message',
          messages: [keep('subject\n\nbody line'), keep('second')],
          expected:
            '# This is a combination of 2 commits.\n' +
            '# This is the 1st commit message:\n' +
            '\n' +
            'subject\n' +
            '\n' +
            'body line\n' +
            '\n' +
            '# This is the commit message #2:\n' +
            '\n' +
            'second\n',
        },
      ])('Then $label', ({ messages, expected }) => {
        // Arrange + Act
        const result = buildCombinedMessage(messages);

        // Assert
        expect(result).toBe(expected);
      });
    });

    describe.each(['squash!', 'fixup!', 'amend!'])('When a kept member opens with %s', (word) => {
      it.each([
        {
          label: 'its subject',
          message: `${word} one\n\nmore\n`,
          block: `# ${word} one\n\nmore\n`,
        },
        { label: 'a subject alone', message: `${word} one`, block: `# ${word} one\n` },
        { label: 'the word alone', message: `${word}\n\nmore\n`, block: `# ${word}\n\nmore\n` },
        {
          label: 'a word no space follows',
          message: `${word}one\n\nmore\n`,
          block: `# ${word}one\n\nmore\n`,
        },
        {
          label: 'every line of a subject over several',
          message: `${word} one\ntwo\n\tthree\n\nmore\n`,
          block: `# ${word} one\n# two\n#\tthree\n\nmore\n`,
        },
        {
          label: 'a subject a whitespace line ends',
          message: `${word} one\n \t\r\nmore\n`,
          block: `# ${word} one\n \t\r\nmore\n`,
        },
        {
          label: 'a subject a form feed line does not end',
          message: `${word} one\n\f\nmore\n`,
          block: `# ${word} one\n# \f\n# more\n`,
        },
        {
          label: 'a subject under blank lines, which go',
          message: `\n \n${word} one\n\nmore\n`,
          block: `# ${word} one\n\nmore\n`,
        },
      ])('Then it comments out $label', ({ message, block }) => {
        // Arrange
        const sut = buildCombinedMessage;

        // Act
        const result = sut([keep('base'), keep(message)]);

        // Assert
        expect(result.split('# This is the commit message #2:\n\n')[1]).toBe(block);
      });

      it.each([
        { label: 'after a space', message: ` ${word} one\n\nmore\n` },
        { label: 'in capitals', message: `${word.toUpperCase()} one\n\nmore\n` },
        { label: 'on the second line', message: `two\n${word} one\n` },
        { label: 'in the body', message: `two\n\n${word} one\n` },
      ])('Then a member that holds the word $label stays whole', ({ message }) => {
        // Arrange
        const sut = buildCombinedMessage;

        // Act
        const result = sut([keep('base'), keep(message)]);

        // Assert
        expect(result.split('# This is the commit message #2:\n\n')[1]).toBe(message);
      });

      it('Then the member after another one is commented out too', () => {
        // Arrange
        const sut = buildCombinedMessage;

        // Act
        const result = sut([keep('base'), skip('next'), keep(`${word} one\n\nmore`)]);

        // Assert
        expect(result.split('# This is the commit message #3:\n\n')[1]).toBe(
          `# ${word} one\n\nmore\n`,
        );
      });

      it('Then the first message of the group stays whole', () => {
        // Arrange
        const sut = buildCombinedMessage;

        // Act
        const result = sut([keep(`${word} one\n\nmore\n`)]);

        // Assert
        expect(result).toBe(
          `# This is a combination of 1 commit.\n# This is the 1st commit message:\n\n${word} one\n\nmore\n`,
        );
      });
    });

    describe('When a skipped member holds a line that opens with a tab', () => {
      it('Then no space follows the comment mark', () => {
        // Arrange
        const sut = buildCombinedMessage;

        // Act
        const result = sut([keep('base'), skip('one\n\ttab')]);

        // Assert
        expect(result.endsWith('will be skipped:\n\n# one\n#\ttab\n')).toBe(true);
      });
    });

    describe('When the messages open with blank lines', () => {
      it('Then every block drops them', () => {
        // Arrange
        const sut = buildCombinedMessage;

        // Act
        const result = sut([keep('\n \none'), keep('\n\ntwo'), skip('\n\nthree')]);

        // Assert
        expect(result).toBe(sut([keep('one'), keep('two'), skip('three')]));
      });
    });

    describe('When a message holds 200 000 line feeds before its last line', () => {
      it('Then it keeps them all within a few seconds', () => {
        // Arrange
        const sut = buildCombinedMessage;
        const message = `one${'\n'.repeat(200_000)}end`;
        const start = performance.now();

        // Act
        const result = sut([{ message }]);

        // Assert
        expect(performance.now() - start).toBeLessThan(5_000);
        expect(result.endsWith(`${message}\n`)).toBe(true);
      });
    });

    describe('When a message carries a trailing newline', () => {
      it('Then normalises it to exactly one separating newline', () => {
        // Arrange + Act
        const withNewline = buildCombinedMessage([keep('a\n'), keep('b\n')]);
        const without = buildCombinedMessage([keep('a'), keep('b')]);

        // Assert
        expect(withNewline).toBe(without);
      });
    });
  });
});

describe('rebase squash first-commit-message reader', () => {
  describe('Given firstCommitMessage', () => {
    describe('When given a template built from several members', () => {
      it.each([
        { label: 'a kept member', members: [keep('base'), keep('next')], base: 'base\n' },
        { label: 'a skipped member', members: [keep('base'), skip('next')], base: 'base\n' },
        {
          label: 'a multi-line base',
          members: [keep('base\n\nbody'), keep('next')],
          base: 'base\n\nbody\n',
        },
        { label: 'the base alone', members: [keep('base')], base: 'base\n' },
        {
          label: 'a base that opens with fixup!',
          members: [keep('fixup! base\n\nbody'), keep('squash! next')],
          base: 'fixup! base\n\nbody\n',
        },
      ])('Then it returns the base message of $label', ({ members, base }) => {
        // Arrange
        const template = buildCombinedMessage(members);
        const sut = firstCommitMessage;

        // Act
        const result = sut(template);

        // Assert
        expect(result).toBe(base);
      });
    });

    describe('When given a lone block whose message ends without a newline', () => {
      it('Then it returns the whole message with one trailing newline', () => {
        // Arrange
        const template =
          '# This is a combination of 1 commit.\n# This is the 1st commit message:\n\nbase';
        const sut = firstCommitMessage;

        // Act
        const result = sut(template);

        // Assert
        expect(result).toBe('base\n');
      });
    });

    describe('When given text that is not a combined template', () => {
      it('Then it returns undefined', () => {
        // Arrange
        const sut = firstCommitMessage;

        // Act
        const result = sut('plain message\n');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});
