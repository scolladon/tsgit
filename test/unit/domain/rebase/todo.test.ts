import { describe, expect, it } from 'vitest';
import type { TsgitError } from '../../../../src/domain/error.js';
import {
  markOriginallyEmpty,
  parseRebaseTodo,
  parseRebaseTodoLines,
  type RebaseTodoEntry,
  type RebaseTodoLine,
  serializeRebaseTodo,
  sourceTextOf,
  trailingOfTodo,
  withConsumedTodo,
  withTodoTail,
} from '../../../../src/domain/rebase/index.js';
import { serializeRebaseScript } from '../../../../src/domain/rebase/todo.js';

const pick = (oid: string, subject: string): RebaseTodoEntry => ({ action: 'pick', oid, subject });

describe('rebase todo grammar', () => {
  describe('Given serializeRebaseTodo', () => {
    describe('When given a list of rebase todo entries', () => {
      it.each([
        {
          label: 'an empty list returns the empty string',
          entries: [] as ReadonlyArray<RebaseTodoEntry>,
          expected: '',
        },
        {
          label: 'pick entries emit one `pick <oid> # <subject>` line per entry with a trailing LF',
          entries: [pick('9dac856', 't1 subject'), pick('335bfa5', 't2 subject')],
          expected: 'pick 9dac856 # t1 subject\npick 335bfa5 # t2 subject\n',
        },
        {
          label: 'the interactive verbs are each emitted verbatim',
          entries: [
            { action: 'reword', oid: 'aaaaaaa', subject: 'r' },
            { action: 'edit', oid: 'bbbbbbb', subject: 'e' },
            { action: 'squash', oid: 'ccccccc', subject: 's' },
            { action: 'fixup', oid: 'ddddddd', subject: 'f' },
            { action: 'drop', oid: 'eeeeeee', subject: 'd' },
          ] as ReadonlyArray<RebaseTodoEntry>,
          expected:
            'reword aaaaaaa # r\nedit bbbbbbb # e\nsquash ccccccc # s\nfixup ddddddd # f\ndrop eeeeeee # d\n',
        },
        {
          label: 'a full 40-hex oid is written verbatim (tsgit emits full oids)',
          entries: [pick('1e3c39c1814be4b7807a7fec7ee602f0570e55de', 'c1')],
          expected: 'pick 1e3c39c1814be4b7807a7fec7ee602f0570e55de # c1\n',
        },
      ])('Then $label', ({ entries, expected }) => {
        // Arrange + Act
        const result = serializeRebaseTodo(entries);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given parseRebaseTodo', () => {
    describe('When given well-formed todo text', () => {
      it.each([
        {
          label:
            "git's abbreviated-oid output extracts the raw oid token and subject (resolution deferred to the caller)",
          text: 'pick f4cb28d # c1\npick 0a4f2a3 # c2\n',
          expected: [pick('f4cb28d', 'c1'), pick('0a4f2a3', 'c2')],
        },
        {
          label: 'the interactive verbs parse into their action',
          text: 'reword aaaaaaa # r\nedit bbbbbbb # e\nsquash ccccccc # s\nfixup ddddddd # f\ndrop eeeeeee # d\n',
          expected: [
            { action: 'reword', oid: 'aaaaaaa', subject: 'r' },
            { action: 'edit', oid: 'bbbbbbb', subject: 'e' },
            { action: 'squash', oid: 'ccccccc', subject: 's' },
            { action: 'fixup', oid: 'ddddddd', subject: 'f' },
            { action: 'drop', oid: 'eeeeeee', subject: 'd' },
          ],
        },
        {
          label: 'the backup blank and comment lines are skipped',
          text: 'pick aaaaaaa # one\n\n# Rebase abc..def onto abc (2 commands)\n#\n# Commands:\npick bbbbbbb # two\n',
          expected: [
            pick('aaaaaaa', 'one'),
            {
              ...pick('bbbbbbb', 'two'),
              text: '\n# Rebase abc..def onto abc (2 commands)\n#\n# Commands:\npick bbbbbbb # two',
            },
          ],
        },
        {
          label: 'a literal # after the separator keeps the whole remainder as the subject',
          text: 'pick aaaaaaa # fix #42 in parser\n',
          expected: [pick('aaaaaaa', 'fix #42 in parser')],
        },
        {
          label: 'an empty subject parses to an empty string',
          text: 'pick aaaaaaa # \n',
          expected: [pick('aaaaaaa', '')],
        },
      ])('Then $label', ({ text, expected }) => {
        // Arrange + Act
        const result = parseRebaseTodo(text);

        // Assert
        expect(result).toEqual(expected);
      });
    });

    describe.each([
      ['exec make test'],
      ['x make test'],
      ['  exec\tmake test'],
      ['break'],
      ['break '],
      ['b'],
      ['b\t'],
      ['update-ref refs/heads/foo'],
      ['u refs/heads/foo'],
    ])('When a line is the %j verb git runs but the replay cannot', (line) => {
      it('Then it parses as an unsupported line carrying the text as read', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut(`pick aaaaaaa # ok\n${line}\n`);

        // Assert
        expect(result[1]).toEqual({ action: 'unsupported', command: line });
        expect(serializeRebaseTodo(result)).toBe(`pick aaaaaaa # ok\n${line}\n`);
      });
    });

    describe.each([['execute make'], ['breakfast'], ['bb'], ['exec'], ['u'], ['b now']])(
      'When a line is the malformed %j',
      (line) => {
        it('Then throws INVALID_SEQUENCER_TODO carrying the offending line', () => {
          // Arrange
          const sut = parseRebaseTodo;
          let caught: TsgitError | undefined;

          // Act
          try {
            sut(`${line}\n`);
          } catch (err) {
            caught = err as TsgitError;
          }

          // Assert
          expect(caught?.data).toEqual({ code: 'INVALID_SEQUENCER_TODO', reason: line });
        });
      },
    );

    describe('When a pick line has no ` # ` subject separator', () => {
      it('Then it parses the verb and oid with no subject key', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut('pick aaaaaaa\n');

        // Assert
        expect(result).toEqual([{ action: 'pick', oid: 'aaaaaaa' }]);
        expect('subject' in result[0]!).toBe(false);
      });
    });

    describe('When a pick line has an empty subject', () => {
      it('Then the subject is "" and the bytes round-trip', () => {
        // Arrange
        const text = 'pick aaaaaaa # \n';
        const sut = parseRebaseTodo;

        // Act
        const result = sut(text);

        // Assert
        expect(result).toEqual([{ action: 'pick', oid: 'aaaaaaa', subject: '' }]);
        expect(serializeRebaseTodo(result)).toBe(text);
      });
    });

    describe.each([
      ['p', 'pick'],
      ['r', 'reword'],
      ['e', 'edit'],
      ['s', 'squash'],
      ['f', 'fixup'],
      ['d', 'drop'],
    ] as const)('When a line opens with the one-letter alias %s', (alias, action) => {
      it(`Then it reads as ${action}`, () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut(`${alias} aaaaaaa\n`);

        // Assert
        expect(result).toEqual([{ action, oid: 'aaaaaaa', text: `${alias} aaaaaaa` }]);
      });
    });

    describe('When the object name is followed by text without a ` # ` separator', () => {
      it('Then the first word is the oid and the text is no subject', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut('pick aaaaaaa t1 more\n');

        // Assert
        expect(result).toEqual([{ action: 'pick', oid: 'aaaaaaa', text: 'pick aaaaaaa t1 more' }]);
        expect('subject' in result[0]!).toBe(false);
      });
    });

    describe('When a line is indented or its verb is tab-separated', () => {
      it('Then it reads as git reads it', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut('  e\taaaaaaa\n');

        // Assert
        expect(result).toEqual([{ action: 'edit', oid: 'aaaaaaa', text: '  e\taaaaaaa' }]);
      });
    });

    describe('When the object name ends in a carriage return', () => {
      it('Then the carriage return belongs to the name, as git has it', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut('pick aaaaaaa\r\n');

        // Assert
        expect(result).toEqual([{ action: 'pick', oid: 'aaaaaaa\r' }]);
      });
    });

    describe.each([
      ['-C', 'replace'],
      ['-c', 'edit'],
    ] as const)('When a fixup line carries %s', (flag, fixupMessage) => {
      it('Then the object name is the word after the flag', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut(`f ${flag} aaaaaaa # s\n`);

        // Assert
        expect(result).toEqual([
          {
            action: 'fixup',
            oid: 'aaaaaaa',
            subject: 's',
            fixupMessage,
            text: `f ${flag} aaaaaaa # s`,
          },
        ]);
      });
    });

    describe('When a pick line starts its name with -C', () => {
      it('Then -C is the object name', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut('pick -C aaaaaaa\n');

        // Assert
        expect(result).toEqual([{ action: 'pick', oid: '-C', text: 'pick -C aaaaaaa' }]);
      });
    });

    describe('When a fixup line holds a flag and no object name', () => {
      it('Then throws INVALID_SEQUENCER_TODO carrying the line', () => {
        // Arrange
        const sut = parseRebaseTodo;
        let caught: TsgitError | undefined;

        // Act
        try {
          sut('fixup -C\n');
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({ code: 'INVALID_SEQUENCER_TODO', reason: 'fixup -C' });
      });
    });

    describe('When a verb is not followed by a space', () => {
      it('Then throws INVALID_SEQUENCER_TODO carrying the line', () => {
        // Arrange
        const sut = parseRebaseTodo;
        let caught: TsgitError | undefined;

        // Act
        try {
          sut('pick-aaaaaaa\n');
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({ code: 'INVALID_SEQUENCER_TODO', reason: 'pick-aaaaaaa' });
      });
    });
  });

  describe('Given a line git reads but serializeRebaseTodo would write differently', () => {
    describe('When parsed and serialized again', () => {
      it.each([
        ['an alias', 'p aaaaaaa\n'],
        ['text after the object name', 'pick aaaaaaa t1 more\n'],
        ['an abbreviated oid with indentation', '  \tedit aaaaaaa # s\n'],
        ['a fixup flag', 'f -C aaaaaaa\n'],
        ['comments and blank lines before it', '# keep\n\n  # note\npick aaaaaaa # s\n'],
      ])('Then %s comes back as written', (_name, text) => {
        // Arrange
        const sut = serializeRebaseTodo;

        // Act
        const result = sut(parseRebaseTodo(text));

        // Assert
        expect(result).toBe(text);
      });
    });
  });

  describe('Given a line serializeRebaseTodo writes itself', () => {
    describe('When parsed', () => {
      it('Then the entry carries no text', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut('pick aaaaaaa # s\n');

        // Assert
        expect('text' in result[0]!).toBe(false);
      });
    });
  });

  describe('Given sourceTextOf', () => {
    describe('When the entry carries its text', () => {
      it('Then the text stays whatever the oid resolves to', () => {
        // Arrange
        const entry: RebaseTodoEntry = { action: 'pick', oid: 'aaaaaaa', text: '# c\np aaaaaaa x' };
        const sut = sourceTextOf;

        // Act
        const result = sut(entry, 'a'.repeat(40));

        // Assert
        expect(result).toBe('# c\np aaaaaaa x');
      });
    });

    describe('When the oid resolves to another spelling', () => {
      it('Then the line as written is the text, without its newline', () => {
        // Arrange
        const entry: RebaseTodoEntry = { action: 'edit', oid: 'topic~1', subject: 's' };
        const sut = sourceTextOf;

        // Act
        const result = sut(entry, 'a'.repeat(40));

        // Assert
        expect(result).toBe('edit topic~1 # s');
      });
    });

    describe('When the oid is already the resolved one', () => {
      it('Then there is no text to keep', () => {
        // Arrange
        const entry: RebaseTodoEntry = { action: 'pick', oid: 'a'.repeat(40) };
        const sut = sourceTextOf;

        // Act
        const result = sut(entry, 'a'.repeat(40));

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given parseRebaseTodoLines', () => {
    describe('When a line holds only a carriage return', () => {
      it('Then it counts as a comment and the next instruction keeps its line number', () => {
        // Arrange
        const sut = parseRebaseTodoLines;

        // Act
        const result = sut('pick aaaaaaa\n\r\npick bbbbbbb\n');

        // Assert
        expect(result.map(({ number }) => number)).toEqual([1, 3]);
      });
    });

    describe('When the text holds comments, blank lines and instructions', () => {
      it('Then each instruction carries its 1-based line in the text', () => {
        // Arrange
        const sut = parseRebaseTodoLines;

        // Act
        const result = sut('# keep\npick aaaaaaa\n\n  # indented\nlabel x\ndrop bbbbbbb # s\n');

        // Assert
        expect(result).toEqual([
          { number: 2, line: { action: 'pick', oid: 'aaaaaaa', text: '# keep\npick aaaaaaa' } },
          {
            number: 5,
            line: { action: 'label', label: 'x', text: '\n  # indented\nlabel x' },
          },
          { number: 6, line: { action: 'drop', oid: 'bbbbbbb', subject: 's' } },
        ]);
      });
    });
  });

  describe('Given a --rebase-merges todo', () => {
    const lines: ReadonlyArray<RebaseTodoLine> = [
      { action: 'label', label: 'onto' },
      { action: 'reset', label: 'onto' },
      pick('38b400e', 'c1'),
      { action: 'label', label: 'branch-point' },
      { action: 'reset', label: 'branch-point', subject: 'c1' },
      {
        action: 'merge',
        oid: '5cc0be3',
        labels: ['side', 'other'],
        subject: "Merge branch 'side'",
      },
    ];
    const text =
      'label onto\n\nreset onto\npick 38b400e # c1\nlabel branch-point\n\n' +
      "reset branch-point # c1\nmerge -C 5cc0be3 side other # Merge branch 'side'\n";

    describe('When serialized', () => {
      it('Then each block opens on a blank line before its reset, as git writes it', () => {
        // Arrange
        const sut = serializeRebaseTodo;

        // Act
        const result = sut(lines);

        // Assert
        expect(result).toBe(text);
      });
    });

    describe('When serialized as the generated script', () => {
      it('Then a reset naming no branch carries no branch header', () => {
        // Arrange
        const sut = serializeRebaseScript;

        // Act
        const result = sut(lines);

        // Assert
        expect(result).toBe(text);
      });
    });

    describe('When parsed', () => {
      it('Then label, reset and merge lines read back as their instructions', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut(`${text}\nreset [new root]\n`);

        // Assert
        expect(result).toEqual([...lines, { action: 'reset', label: '[new root]' }]);
      });
    });

    describe('When a merge line names no label', () => {
      it('Then throws INVALID_SEQUENCER_TODO carrying the line', () => {
        // Arrange
        const sut = parseRebaseTodo;
        let caught: TsgitError | undefined;

        // Act
        try {
          sut('merge -C 5cc0be3 # Merge\n');
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data.code).toBe('INVALID_SEQUENCER_TODO');
        if (caught?.data.code === 'INVALID_SEQUENCER_TODO') {
          expect(caught.data.reason).toBe('merge -C 5cc0be3 # Merge');
        }
      });
    });
  });
});

describe('Given a subjectless drop line, When serialized', () => {
  it('Then it is "drop nosuch\\n"', () => {
    // Arrange
    const sut = serializeRebaseTodo;

    // Act
    const result = sut([{ action: 'drop', oid: 'nosuch' }]);

    // Assert
    expect(result).toBe('drop nosuch\n');
  });
});

describe('markOriginallyEmpty', () => {
  describe('Given a subjectless commit line whose oid is in the set', () => {
    describe('When markOriginallyEmpty runs', () => {
      it('Then it is returned unchanged', () => {
        // Arrange
        const sut = markOriginallyEmpty;
        const lines: ReadonlyArray<RebaseTodoLine> = [{ action: 'pick', oid: 'aaaaaaa' }];

        // Act
        const result = sut(lines, new Set(['aaaaaaa']));

        // Assert
        expect(result).toEqual(lines);
      });
    });
  });

  describe('Given a line of each commit verb whose oid is in the set', () => {
    describe('When markOriginallyEmpty runs', () => {
      it.each(['pick', 'reword', 'edit', 'squash', 'fixup', 'drop'] as const)(
        'Then the %s subject ends with " # empty"',
        (action) => {
          // Arrange
          const sut = markOriginallyEmpty;
          const lines: ReadonlyArray<RebaseTodoLine> = [{ action, oid: 'aaaaaaa', subject: 's' }];

          // Act
          const result = sut(lines, new Set(['aaaaaaa']));

          // Assert
          expect(result).toEqual([{ action, oid: 'aaaaaaa', subject: 's # empty' }]);
        },
      );
    });
  });

  describe('Given label, reset and merge lines whose oid is in the set', () => {
    describe('When markOriginallyEmpty runs', () => {
      it('Then they are returned unchanged', () => {
        // Arrange
        const sut = markOriginallyEmpty;
        const lines: ReadonlyArray<RebaseTodoLine> = [
          { action: 'label', label: 'onto' },
          { action: 'reset', label: 'onto', subject: 'r' },
          { action: 'merge', oid: 'aaaaaaa', labels: ['x'], subject: 'm' },
        ];

        // Act
        const result = sut(lines, new Set(['aaaaaaa']));

        // Assert
        expect(result).toEqual(lines);
      });
    });
  });

  describe('Given a commit line whose oid is not in the set', () => {
    describe('When markOriginallyEmpty runs', () => {
      it('Then it is unchanged', () => {
        // Arrange
        const sut = markOriginallyEmpty;
        const lines = [pick('aaaaaaa', 's')];

        // Act
        const result = sut(lines, new Set(['bbbbbbb']));

        // Assert
        expect(result).toEqual([pick('aaaaaaa', 's')]);
      });
    });
  });

  describe('Given the input array', () => {
    describe('When markOriginallyEmpty runs', () => {
      it('Then the input is not mutated', () => {
        // Arrange
        const sut = markOriginallyEmpty;
        const lines = [pick('aaaaaaa', 's')];

        // Act
        sut(lines, new Set(['aaaaaaa']));

        // Assert
        expect(lines).toEqual([pick('aaaaaaa', 's')]);
      });
    });
  });

  describe('Given "pick <oid> # s # empty"', () => {
    describe('When parsed then serialized', () => {
      it('Then the bytes round-trip', () => {
        // Arrange
        const text = 'pick aaaaaaa # s # empty\n';

        // Act
        const result = serializeRebaseTodo(parseRebaseTodo(text));

        // Assert
        expect(result).toBe(text);
      });
    });
  });

  describe.each([
    ['a comment before a label', '# note\nlabel onto\n'],
    ['a comment before a reset', '# note\nreset onto\n'],
    ['a blank line then a comment before a reset', '\n# note\n\nreset onto # base\n'],
    ['a comment before a merge', '# note\nmerge -C aaaaaaa topic # subject\n'],
    ['a reset not opened by a blank line', 'pick aaaaaaa # s\nreset onto\n'],
  ])('Given a todo holding %s', (_name, text) => {
    describe('When parsed then serialized', () => {
      it('Then the bytes round-trip', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = serializeRebaseTodo(sut(text));

        // Assert
        expect(result).toBe(text);
      });
    });
  });

  describe.each([
    ['text with no instruction', '# a\n\n', '# a\n\n'],
    ['an instruction then a comment', 'pick a\n# tail\n', '# tail\n'],
    ['an instruction then nothing', 'pick a\n', ''],
    ['an instruction without a final newline', 'pick a', ''],
    ['a comment without a final newline', 'pick a\n# tail', '# tail'],
    ['a blank line, a comment and a blank line', 'pick a\n\n# t\n\n', '\n# t\n\n'],
    ['a comment between two instructions', 'pick a\n# mid\npick b\n', ''],
  ])('Given trailingOfTodo on %s', (_name, text, expected) => {
    describe('When it reads the text', () => {
      it('Then it returns what follows the last instruction', () => {
        // Arrange
        const sut = trailingOfTodo;

        // Act
        const result = sut(text);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe.each([
    ['text with no instruction', 'pick b\n', '# a\n\n', 'pick b\n# a\n\n'],
    ['an instruction then a comment', 'pick b\n', 'pick a\n# tail\n', 'pick b\n# tail\n'],
    ['an instruction then nothing', 'pick b\n', 'pick a\n', 'pick b\n'],
    ['an instruction without a final newline', 'pick b\n', 'pick a', 'pick b'],
    ['an instruction without a final newline and nothing to run', '', 'pick a', ''],
    ['a comment without a final newline', 'pick b\n', 'pick a\n# tail', 'pick b\n# tail'],
    ['an empty file', 'pick b\n', '', 'pick b\n'],
  ])('Given withTodoTail on %s', (_name, remaining, previous, expected) => {
    describe('When it writes the lines still to run', () => {
      it('Then the tail of the previous file follows them as the file held it', () => {
        // Arrange
        const sut = withTodoTail;

        // Act
        const result = sut(remaining, previous);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe.each([
    [
      'an unterminated last line with nothing left to run',
      'edit a\n',
      '',
      'pick a\nedit a',
      'edit a',
    ],
    [
      'a terminated last line with nothing left to run',
      'edit a\n',
      '',
      'pick a\nedit a\n',
      'edit a\n',
    ],
    [
      'an unterminated last line with lines left to run',
      'edit a\n',
      'pick b\n',
      'edit a\npick b',
      'edit a\n',
    ],
    ['an empty file', 'edit a\n', '', '', 'edit a\n'],
  ])('Given withConsumedTodo on %s', (_name, done, remaining, previous, expected) => {
    describe('When it writes the lines consumed so far', () => {
      it('Then only a consumed unterminated last line loses its newline', () => {
        // Arrange
        const sut = withConsumedTodo;

        // Act
        const result = sut(done, remaining, previous);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe.each([
    ['l', 'l x', { action: 'label', label: 'x', text: 'l x' }],
    ['t', 't x # onto', { action: 'reset', label: 'x', subject: 'onto', text: 't x # onto' }],
    [
      'm',
      'm -C aaaaaaa x y # s',
      {
        action: 'merge',
        oid: 'aaaaaaa',
        labels: ['x', 'y'],
        subject: 's',
        text: 'm -C aaaaaaa x y # s',
      },
    ],
  ])('Given the one-letter verb %s', (_verb, source, expected) => {
    describe('When parsed', () => {
      it('Then it reads as the full verb and keeps the line as written', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act
        const result = sut(`${source}\n`);

        // Assert
        expect(result).toEqual([expected]);
        expect(serializeRebaseTodo(result)).toBe(`${source}\n`);
      });
    });
  });
});
