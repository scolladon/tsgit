import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  type GitmodulesRow,
  parseGitmodules,
} from '../../../../src/application/primitives/parse-gitmodules.js';

// Value alphabet kept free of INI metacharacters (#, ;, ", \, newline, ]) so the
// round-trip reflects the grammar, not comment/quote handling (those are the
// config-read tokenizer's own tests).
const arbValue = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom('a', 'b', '/', '.', '-', '_', '1'), { minLength: 1, maxLength: 8 })
    .map((parts) => parts.join(''));

/** A url or a path the reader keeps: one that opens with a dash is dropped. */
const arbKeptValue = (): fc.Arbitrary<string> =>
  arbValue().filter((value) => !value.startsWith('-'));

const arbSafeName = (): fc.Arbitrary<string> =>
  fc.constantFrom(
    'a',
    'libs/sub',
    'x.y',
    'foo',
    'deep/nested/mod',
    'm1',
    't\tb',
    'Icon\r',
    'q\r/f',
  );

const arbUnsafeName = (): fc.Arbitrary<string> =>
  fc.constantFrom('../evil', '-flag', 'a/../b', '/abs', 'C:/x', '', 'a\r/../x');

const arbRow = (name: string): fc.Arbitrary<GitmodulesRow> =>
  fc.record(
    {
      name: fc.constant(name),
      path: arbKeptValue(),
      url: arbKeptValue(),
      update: fc.constantFrom('checkout', 'rebase', 'merge', 'none'),
      branch: arbValue(),
      ignore: fc.constantFrom('none', 'untracked', 'dirty', 'all'),
    },
    { requiredKeys: ['name', 'path', 'url'] },
  );

const serialize = (rows: ReadonlyArray<GitmodulesRow>): string =>
  rows
    .map((r) => {
      const lines = [`[submodule "${r.name}"]`];
      if (r.path !== undefined) lines.push(`\tpath = ${r.path}`);
      if (r.url !== undefined) lines.push(`\turl = ${r.url}`);
      if (r.update !== undefined) lines.push(`\tupdate = ${r.update}`);
      if (r.branch !== undefined) lines.push(`\tbranch = ${r.branch}`);
      if (r.ignore !== undefined) lines.push(`\tignore = ${r.ignore}`);
      return lines.join('\n');
    })
    .join('\n')
    .concat('\n');

describe('parseGitmodules properties', () => {
  describe('Given arbitrary safe-named submodule rows serialised to .gitmodules', () => {
    describe('When parsed back', () => {
      it('Then name/path/url/update/branch/ignore round-trip, in order', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(
            fc
              .uniqueArray(arbSafeName(), { minLength: 1, maxLength: 5 })
              .chain((names) => fc.tuple(...names.map((n) => arbRow(n)))),
            (rows) => {
              const result = parseGitmodules(serialize(rows));
              expect(result).toEqual(rows);
            },
          ),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given a mix of safe- and unsafe-named sections', () => {
    describe('When parsed', () => {
      it('Then no unsafe-named row survives and safe ones are preserved', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbSafeName(), arbUnsafeName(), (safe, unsafe) => {
            const text = serialize([
              { name: unsafe, path: 'u' },
              { name: safe, path: 's' },
            ]);
            const result = parseGitmodules(text);
            expect(result.map((r) => r.name)).toEqual([safe]);
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given a key without a value between two runs of rows', () => {
    describe('When parsed', () => {
      it('Then the rows before it are all there is', () => {
        // Arrange
        const sut = parseGitmodules;
        const names = fc.uniqueArray(arbSafeName(), { minLength: 1, maxLength: 5 });
        const rowsAndCut = names
          .chain((given) => fc.tuple(...given.map((name) => arbRow(name))))
          .chain((rows) => fc.tuple(fc.constant(rows), fc.nat({ max: rows.length - 1 })));
        const keys = fc.constantFrom('path', 'url', 'update', 'branch', 'ignore');
        fc.assert(
          fc.property(rowsAndCut, keys, ([rows, cut], key) => {
            const before = rows.slice(0, cut + 1);
            const text = `${serialize(before)}\t${key}\n${serialize(rows.slice(cut + 1))}`;

            // Act
            const result = sut(text);

            // Assert
            expect(result).toEqual(before);
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given sections of one name that give a path and a url many times', () => {
    describe('When parsed', () => {
      it('Then the last value of each that opens with no dash stands', () => {
        // Arrange
        const sut = parseGitmodules;
        const lines = fc.array(
          fc.record({
            key: fc.constantFrom('path', 'url'),
            value: fc.oneof(
              arbKeptValue(),
              arbValue().map((value) => `-${value}`),
              fc.constant('-'),
            ),
            quoted: fc.boolean(),
            opens: fc.boolean(),
          }),
          { maxLength: 8 },
        );
        fc.assert(
          fc.property(lines, (given) => {
            const text = given
              .map(({ key, value, quoted, opens }) => {
                const line = `\t${key} = ${quoted ? `"${value}"` : value}\n`;
                return opens ? `[submodule "a"]\n${line}` : line;
              })
              .join('');
            const lastOf = (wanted: string): string | undefined =>
              given.filter(({ key, value }) => key === wanted && !value.startsWith('-')).at(-1)
                ?.value;

            // Act
            const [result] = sut(`[submodule "a"]\n${text}`);

            // Assert
            expect({ path: result?.path, url: result?.url }).toEqual({
              path: lastOf('path'),
              url: lastOf('url'),
            });
          }),
          { numRuns: 200, seed: 17456 },
        );
      });
    });
  });
});
