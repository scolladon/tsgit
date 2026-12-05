import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  markOriginallyEmpty,
  parseRebaseTodo,
  type RebaseTodoEntry,
  serializeRebaseTodo,
} from '../../../../src/domain/rebase/index.js';
import { arbRebaseMergesTodo, arbRebaseTodoList } from './arbitraries.js';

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

  describe('Given an arbitrary subjectless todo, When serialized then parsed', () => {
    it('Then it round-trips', () => {
      // Arrange
      const sut = parseRebaseTodo;

      // Act + Assert
      fc.assert(
        fc.property(
          arbRebaseTodoList().map((lines) => lines.map(({ action, oid }) => ({ action, oid }))),
          (lines) => {
            expect(sut(serializeRebaseTodo(lines))).toEqual(lines);
          },
        ),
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
