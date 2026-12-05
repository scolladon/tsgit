import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  markOriginallyEmpty,
  parseRebaseTodo,
  parseRebaseTodoLines,
  type RebaseTodoEntry,
  serializeRebaseTodo,
} from '../../../../src/domain/rebase/index.js';
import {
  arbOid,
  arbRebaseMergesTodo,
  arbRebaseTodoEntry,
  arbRebaseTodoList,
  arbSubject,
} from './arbitraries.js';

const MARK = ' # empty';

describe('rebase todo properties', () => {
  describe('Given an arbitrary rebase todo list, When serialized then parsed', () => {
    it('Then the round-trip preserves the entries', () => {
      // Arrange + Act + Assert
      fc.assert(
        fc.property(arbRebaseTodoList(), (entries) => {
          expect(parseRebaseTodo(serializeRebaseTodo(entries))).toEqual(entries);
        }),
        { numRuns: 200 },
      );
    });
  });

  describe('Given an arbitrary todo mixing subjectless and subject-carrying lines, When serialized then parsed', () => {
    it('Then it round-trips', () => {
      // Arrange
      const sut = parseRebaseTodo;
      const arbMixed = fc
        .array(fc.tuple(arbRebaseTodoEntry(), fc.boolean()), { maxLength: 12 })
        .map((rows) =>
          rows.map(([entry, subjectless]) =>
            subjectless ? { action: entry.action, oid: entry.oid } : entry,
          ),
        );

      // Act + Assert
      fc.assert(
        fc.property(arbMixed, (lines) => {
          expect(sut(serializeRebaseTodo(lines))).toEqual(lines);
        }),
        { numRuns: 200 },
      );
    });
  });

  describe('Given an arbitrary --rebase-merges todo, When serialized then parsed', () => {
    it('Then the round-trip preserves label, reset and merge lines', () => {
      // Arrange
      const sut = parseRebaseTodo;

      // Act + Assert
      fc.assert(
        fc.property(arbRebaseMergesTodo(), (lines) => {
          expect(sut(serializeRebaseTodo(lines))).toEqual(lines);
        }),
        { numRuns: 200 },
      );
    });
  });
});

describe('git todo line forms', () => {
  const VERBS = [
    ['pick', 'pick'],
    ['p', 'pick'],
    ['reword', 'reword'],
    ['r', 'reword'],
    ['edit', 'edit'],
    ['e', 'edit'],
    ['squash', 'squash'],
    ['s', 'squash'],
    ['fixup', 'fixup'],
    ['f', 'fixup'],
    ['drop', 'drop'],
    ['d', 'drop'],
  ] as const;
  const arbBlanks = (min: number): fc.Arbitrary<string> =>
    fc.array(fc.constantFrom(' ', '\t'), { minLength: min, maxLength: 3 }).map((a) => a.join(''));

  describe('Given any verb or alias, indentation, separator and text after the object name', () => {
    describe('When parsed', () => {
      it('Then the line names the verb and the first word as its oid', () => {
        // Arrange
        const sut = parseRebaseTodo;

        // Act + Assert
        fc.assert(
          fc.property(
            fc.constantFrom(...VERBS),
            arbBlanks(0),
            arbBlanks(1),
            arbOid(),
            fc.oneof(
              fc.constant(''),
              arbSubject().map((text) => ` ${text}`),
            ),
            ([word, action], indent, separator, oid, tail) => {
              const [entry] = sut(`${indent}${word}${separator}${oid}${tail}\n`);
              expect(entry).toMatchObject({ action, oid });
            },
          ),
          { numRuns: 200 },
        );
      });
    });
  });
});

describe('git todo line text', () => {
  describe('Given instruction lines in any form git reads, with comments between them', () => {
    describe('When parsed then serialized', () => {
      it('Then the text comes back byte for byte', () => {
        // Arrange
        const sut = (text: string): string => serializeRebaseTodo(parseRebaseTodo(text));
        const arbLine = fc
          .tuple(
            fc.constantFrom('', '# note\n', '\n', '  # note\n'),
            fc.constantFrom('', ' ', '\t'),
            fc.constantFrom(
              'pick',
              'p',
              'e',
              'edit',
              's',
              'fixup',
              'f',
              'd',
              'drop',
              'r',
              'reword',
            ),
            fc.constantFrom(' ', '\t', '  '),
            arbOid(),
            fc.oneof(
              fc.constant(''),
              arbSubject().map((text) => ` ${text}`),
            ),
          )
          .map(
            ([comment, indent, verb, gap, oid, tail]) =>
              `${comment}${indent}${verb}${gap}${oid}${tail}\n`,
          );

        // Act + Assert
        fc.assert(
          fc.property(fc.array(arbLine, { maxLength: 8 }), (rows) => {
            const text = rows.join('');
            expect(sut(text)).toBe(text);
          }),
          { numRuns: 200 },
        );
      });
    });
  });
});

describe('todo line numbers', () => {
  describe('Given instructions interleaved with comment and blank lines', () => {
    describe('When parsed with their lines', () => {
      it('Then each instruction is numbered by its line in the text', () => {
        // Arrange
        const sut = parseRebaseTodoLines;
        const arbFiller = fc.constantFrom('', '# note', '  # note', ' \t');

        // Act + Assert
        fc.assert(
          fc.property(
            fc.array(
              fc.record({
                before: fc.array(arbFiller, { maxLength: 3 }),
                entry: arbRebaseTodoEntry(),
              }),
              { maxLength: 8 },
            ),
            (items) => {
              const rows = items.flatMap(({ before, entry }) => [
                ...before,
                serializeRebaseTodo([entry]).slice(0, -1),
              ]);
              const parsed = sut(`${rows.join('\n')}\n`);
              const expected = rows.flatMap((row, index) =>
                /^(#| |\t|$)/.test(row) ? [] : [index + 1],
              );
              expect(parsed.map(({ number }) => number)).toEqual(expected);
              expect(parsed.map(({ line }) => line)).toMatchObject(items.map(({ entry }) => entry));
            },
          ),
          { numRuns: 100 },
        );
      });
    });
  });
});

describe('markOriginallyEmpty properties', () => {
  describe('Given an arbitrary todo and an arbitrary subset of its oids', () => {
    describe('When marked', () => {
      it('Then serializing and parsing round-trips the marked lines', () => {
        // Arrange
        const sut = markOriginallyEmpty;

        // Act + Assert
        fc.assert(
          fc.property(
            arbRebaseTodoList().chain((lines) =>
              fc.tuple(fc.constant(lines), fc.subarray(lines.map((line) => line.oid))),
            ),
            ([lines, oids]) => {
              const marked = sut(lines, new Set(oids));
              expect(parseRebaseTodo(serializeRebaseTodo(marked))).toEqual(marked);
            },
          ),
          { numRuns: 200 },
        );
      });

      it('Then exactly the lines whose oid is in the subset change, each by the mark suffix', () => {
        // Arrange
        const sut = markOriginallyEmpty;

        // Act + Assert
        fc.assert(
          fc.property(
            arbRebaseTodoList().chain((lines) =>
              fc.tuple(fc.constant(lines), fc.subarray(lines.map((line) => line.oid))),
            ),
            ([lines, oids]) => {
              const marked = sut(lines, new Set(oids));
              const changed = marked.filter((line, index) => line !== lines[index]);
              expect(changed.length).toBe(lines.filter((line) => oids.includes(line.oid)).length);
              const expected = lines.map((line) =>
                oids.includes(line.oid) ? `${line.subject}${MARK}` : line.subject,
              );
              expect(marked.map((line) => (line as RebaseTodoEntry).subject)).toEqual(expected);
            },
          ),
          { numRuns: 100 },
        );
      });
    });
  });
});
