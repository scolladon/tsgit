import { describe, expect, it } from 'vitest';

import { TsgitError } from '../../../../src/domain/error.js';
import { FilePath } from '../../../../src/domain/objects/object-id.js';
import { buildConeSpec, serializeCone } from '../../../../src/domain/sparse/cone.js';
import {
  buildSparseMatcher,
  MAX_SPARSE_PATTERN_BYTES,
  MAX_SPARSE_PATTERNS,
  parseSparseCheckout,
} from '../../../../src/domain/sparse/parse-sparse-checkout.js';

const path = (p: string): FilePath => FilePath.from(p);

/** A pattern of `MAX_SPARSE_PATTERN_BYTES` bytes. */
const AT_LIMIT = `/${'a'.repeat(MAX_SPARSE_PATTERN_BYTES - 1)}`;

describe('parseSparseCheckout', () => {
  describe('Given file text and a coneRequested flag', () => {
    describe('When parsed', () => {
      it.each([
        {
          text: serializeCone(buildConeSpec(['src/app'])),
          coneRequested: true,
          mode: 'cone',
          degraded: false,
          label: 'a cone-shaped file with coneRequested yields a cone spec and degraded false',
        },
        {
          // `*.ts` is not a cone-shaped line.
          text: '/*\n!/*/\n*.ts\n',
          coneRequested: true,
          mode: 'no-cone',
          degraded: true,
          label: 'a non-cone-shaped file with coneRequested falls back with degraded true',
        },
        {
          text: '/src/\n*.ts\n',
          coneRequested: false,
          mode: 'no-cone',
          degraded: false,
          label:
            'a non-cone file with coneRequested false yields a no-cone spec and degraded false',
        },
      ])('Then $label', ({ text, coneRequested, mode, degraded }) => {
        // Arrange + Act
        const result = parseSparseCheckout(text, coneRequested);

        // Assert
        expect(result.spec.mode).toBe(mode);
        expect(result.degraded).toBe(degraded);
      });
    });
  });

  describe('Given a cone file whose parent line is in another case than its directory', () => {
    describe('When parsed', () => {
      it.each([
        { options: { ignoreCase: true }, degraded: false, label: 'a cone with ignoreCase' },
        { options: {}, degraded: true, label: 'no cone without it' },
      ])('Then it is $label', ({ options, degraded }) => {
        // Arrange
        const sut = parseSparseCheckout;

        // Act
        const result = sut('/D/\n!/d/*/\n', true, options);

        // Assert
        expect(result.degraded).toBe(degraded);
      });
    });
  });

  describe('Given a non-cone file with comment and blank lines', () => {
    describe('When parsed', () => {
      it('Then those lines are skipped', () => {
        // Arrange
        const text = '# comment\n\n/src/\n';

        // Act
        const result = parseSparseCheckout(text, false);

        // Assert
        expect(result.spec).toMatchObject({ mode: 'no-cone' });
        if (result.spec.mode === 'no-cone') {
          expect(result.spec.rules).toHaveLength(1);
        }
      });
    });
  });

  describe('Given a pattern of exactly the byte limit', () => {
    describe('When parsed', () => {
      it('Then it is accepted', () => {
        // Arrange — a single line of `MAX_SPARSE_PATTERN_BYTES` ASCII bytes.
        const text = '/'.concat('a'.repeat(MAX_SPARSE_PATTERN_BYTES - 1));

        // Act
        const result = parseSparseCheckout(text, false);

        // Assert
        expect(result.spec.mode).toBe('no-cone');
      });
    });
  });

  describe('Given a pattern one byte over the limit', () => {
    describe('When parsed', () => {
      it('Then it throws INVALID_OPTION', () => {
        // Arrange
        const text = '/'.concat('a'.repeat(MAX_SPARSE_PATTERN_BYTES));

        // Act
        let caught: unknown;
        try {
          parseSparseCheckout(text, false);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_OPTION',
          option: 'patterns',
          reason: `pattern exceeds max length ${MAX_SPARSE_PATTERN_BYTES} bytes`,
        });
      });
    });
  });

  describe('Given a line over the byte limit whose pattern is within it', () => {
    describe('When parsed', () => {
      it.each([
        { label: 'a long comment', line: `#${'c'.repeat(300)}`, sources: [] },
        {
          label: 'long trailing spaces, then a CR',
          line: `/d/${' '.repeat(300)}\r`,
          sources: ['/d/'],
        },
        { label: 'a long text after a NUL', line: `/d/\0${'x'.repeat(300)}`, sources: ['/d/'] },
        { label: 'a pattern of the limit, then a CR', line: `${AT_LIMIT}\r`, sources: [AT_LIMIT] },
      ])('Then $label is accepted', ({ line, sources }) => {
        // Arrange
        const sut = parseSparseCheckout;

        // Act
        const result = sut(`${line}\n`, false);

        // Assert
        expect(result.spec).toMatchObject({
          mode: 'no-cone',
          rules: sources.map((source) => ({ source })),
        });
      });
    });
  });

  describe('Given a pattern one byte over the limit, then a CR', () => {
    describe('When parsed', () => {
      it('Then it throws INVALID_OPTION', () => {
        // Arrange
        const sut = parseSparseCheckout;

        // Act
        let caught: unknown;
        try {
          sut(`${AT_LIMIT}a\r\n`, false);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_OPTION',
          option: 'patterns',
          reason: `pattern exceeds max length ${MAX_SPARSE_PATTERN_BYTES} bytes`,
        });
      });
    });
  });

  describe('Given the maximum number of patterns beside lines that leave an empty one', () => {
    describe('When parsed', () => {
      it('Then the empty patterns are not compiled and do not count', () => {
        // Arrange
        const sut = parseSparseCheckout;
        const reals = Array.from({ length: MAX_SPARSE_PATTERNS }, () => '/src/');

        // Act
        const result = sut(['   ', '\r', '\0x', ...reals].join('\n'), false);

        // Assert
        expect(result.spec.mode === 'no-cone' && result.spec.rules.map((r) => r.source)).toEqual(
          reals,
        );
      });
    });
  });

  describe('Given exactly the maximum number of patterns', () => {
    describe('When parsed', () => {
      it('Then it is accepted', () => {
        // Arrange — `MAX_SPARSE_PATTERNS` lines.
        const text = Array.from({ length: MAX_SPARSE_PATTERNS }, () => '/src/').join('\n');

        // Act
        const result = parseSparseCheckout(text, false);

        // Assert
        expect(result.spec.mode).toBe('no-cone');
      });
    });
  });

  describe('Given more than the max raw lines but only blank and comment ones over the budget', () => {
    describe('When parsed', () => {
      it('Then it is accepted', () => {
        // Arrange — the budget bounds effective compiled rules, not raw lines: a
        // file padded with blank/comment lines past `MAX_SPARSE_PATTERNS` but with
        // only one real pattern must parse fine.
        const filler = Array.from({ length: MAX_SPARSE_PATTERNS + 64 }, (_, i) =>
          i % 2 === 0 ? '' : '# comment',
        );
        const text = [...filler, '/src/'].join('\n');

        // Act
        const result = parseSparseCheckout(text, false);

        // Assert — exactly one effective rule survives the blank/comment filler.
        expect(result.spec.mode).toBe('no-cone');
        if (result.spec.mode === 'no-cone') {
          expect(result.spec.rules).toHaveLength(1);
        }
      });
    });
  });

  describe('Given exactly the max real patterns padded with blank lines', () => {
    describe('When parsed', () => {
      it('Then it is accepted', () => {
        // Arrange — `MAX_SPARSE_PATTERNS` real patterns plus blank-line padding;
        // the blank lines do not count toward the budget.
        const reals = Array.from({ length: MAX_SPARSE_PATTERNS }, () => '/src/');
        const text = ['', '# header', ...reals, ''].join('\n');

        // Act
        const result = parseSparseCheckout(text, false);

        // Assert
        expect(result.spec.mode).toBe('no-cone');
        if (result.spec.mode === 'no-cone') {
          expect(result.spec.rules).toHaveLength(MAX_SPARSE_PATTERNS);
        }
      });
    });
  });

  describe('Given one real pattern over the maximum', () => {
    describe('When parsed', () => {
      it('Then it throws INVALID_OPTION', () => {
        // Arrange — `MAX_SPARSE_PATTERNS + 1` real (non-blank, non-comment) lines.
        const text = Array.from({ length: MAX_SPARSE_PATTERNS + 1 }, () => '/src/').join('\n');

        // Act
        let caught: unknown;
        try {
          parseSparseCheckout(text, false);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_OPTION',
          option: 'patterns',
          reason: `pattern file exceeds max ${MAX_SPARSE_PATTERNS} patterns`,
        });
      });
    });
  });
});

describe('buildSparseMatcher', () => {
  describe('Given a cone spec', () => {
    describe('When the matcher is built', () => {
      it('Then it dispatches to the cone matcher', () => {
        // Arrange
        const { spec } = parseSparseCheckout(serializeCone(buildConeSpec(['src/app'])), true);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('src/app/main.ts'))).toBe(true);
        expect(sut(path('docs/guide.md'))).toBe(false);
      });
    });
  });

  describe('Given a no-cone spec', () => {
    describe('When the matcher is built', () => {
      it('Then it dispatches to the non-cone matcher', () => {
        // Arrange
        const { spec } = parseSparseCheckout('/src/\n', false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('src/main.ts'))).toBe(true);
        expect(sut(path('docs/guide.md'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone pattern file with CRLF line endings', () => {
    describe('When parsed', () => {
      it('Then the trailing CR is stripped and patterns match', () => {
        // Arrange — a Windows-written sparse file with `\r\n` terminators. An
        // unstripped `\r` would compile a rule that never matches a real path.
        const { spec } = parseSparseCheckout('/src/\r\n/docs/\r\n', false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('src/main.ts'))).toBe(true);
        expect(sut(path('docs/guide.md'))).toBe(true);
        expect(sut(path('other/x.ts'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone pattern with a mid-line CR', () => {
    describe('When parsed', () => {
      it('Then only a trailing CR is stripped (the inner CR stays literal)', () => {
        // Arrange — a `\r` between `r` and `c`; the strip is anchored to line-end,
        // so the inner CR remains part of the pattern and `src/` must NOT match.
        const { spec } = parseSparseCheckout('/sr\rc/\n', false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('src/main.ts'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone line that holds a NUL', () => {
    describe('When directories are judged', () => {
      it.each([
        { label: 'the text before the NUL', text: '/*\n!/*/\n/d/\0x\n' },
        { label: 'that text without its trailing spaces', text: '/*\n!/*/\n/d/ \0 \r\n' },
      ])('Then the pattern is $label', ({ text }) => {
        // Arrange
        const { spec } = parseSparseCheckout(text, false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('d/f'))).toBe(true);
        expect(sut(path('e/f'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone line of one tab', () => {
    describe('When directories are judged', () => {
      it('Then the one named by a tab is in and another is not', () => {
        // Arrange
        const { spec } = parseSparseCheckout('/*\n!/*/\n\t\n', false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('\t/f'))).toBe(true);
        expect(sut(path('d/f'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone line that ends in two CRs', () => {
    describe.each([{ ignoreCase: false }, { ignoreCase: true }])(
      'When directories are judged with ignoreCase $ignoreCase',
      (options) => {
        it('Then the one whose name ends in a CR is in and the one without is not', () => {
          // Arrange
          const { spec } = parseSparseCheckout('x\r\r\n', false);

          // Act
          const sut = buildSparseMatcher(spec, options);

          // Assert
          expect(sut(path('x\r/f'))).toBe(true);
          expect(sut(path('x/f'))).toBe(false);
        });
      },
    );
  });

  describe('Given buildSparseMatcher with ignoreCase', () => {
    describe('When the spec is non-cone', () => {
      it('Then the rules match ASCII case-insensitively and negations still apply', () => {
        // Arrange
        const { spec } = parseSparseCheckout('/top\n/b/\n!/b/x\n', false);

        // Act
        const sut = buildSparseMatcher(spec, { ignoreCase: true });

        // Assert
        expect(sut(path('TOP'))).toBe(true);
        expect(sut(path('B/f'))).toBe(true);
        expect(sut(path('B/X'))).toBe(false);
      });
    });

    describe('When the spec is cone', () => {
      it('Then the recursive directory matches ASCII case-insensitively', () => {
        // Arrange
        const { spec } = parseSparseCheckout('/*\n!/*/\n/b/\n', true);

        // Act
        const sut = buildSparseMatcher(spec, { ignoreCase: true });

        // Assert
        expect(sut(path('B/f'))).toBe(true);
        expect(sut(path('x/y'))).toBe(false);
      });
    });
  });

  describe('Given buildSparseMatcher without ignoreCase', () => {
    describe.each([
      { label: 'no options', options: undefined },
      { label: 'ignoreCase false', options: { ignoreCase: false } },
    ])('When called with $label', ({ options }) => {
      it.each([
        { mode: 'non-cone', text: '/top\n/b/\n', cone: false },
        { mode: 'cone', text: '/*\n!/*/\n/b/\n', cone: true },
      ])('Then a $mode spec rejects a differently cased path', ({ text, cone }) => {
        // Arrange
        const { spec } = parseSparseCheckout(text, cone);

        // Act
        const sut = buildSparseMatcher(spec, options);

        // Assert
        expect(sut(path('B/f'))).toBe(false);
        expect(sut(path('b/f'))).toBe(true);
      });
    });
  });
});
