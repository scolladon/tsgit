import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { readStatusRenameConfig } from '../../../../src/application/commands/internal/status-rename-config.js';
import {
  findFirstStatusRenameRefusal,
  parseGitBoolean,
  parseIniSections,
  readConfig,
  scanHeaderPrefix,
  walkStatusRenameSlots,
} from '../../../../src/application/primitives/config-read.js';
import type { RenameDetection } from '../../../../src/domain/config/rename-detection.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { Context } from '../../../../src/ports/context.js';
import { arbConfigKey, arbHeaderIdentity } from './arbitraries.js';

/**
 * A grammar-safe config value: 1–12 printable ASCII chars with no characters
 * that would trigger quoting or comment parsing, so the round-trip stays exact.
 */
const arbSafeValue = (): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.integer({ min: 0x21, max: 0x7e }).map((cp) => {
      const ch = String.fromCodePoint(cp);
      return ch === '\\' || ch === '"' || ch === '#' || ch === ';' || ch === '=' ? 'x' : ch;
    }),
    minLength: 1,
    maxLength: 12,
  });

/** Arbitrary for a single alpha character (A–Z or a–z). */
const arbAlpha = (): fc.Arbitrary<string> =>
  fc.oneof(
    fc.integer({ min: 0x41, max: 0x5a }).map((cp) => String.fromCodePoint(cp)), // A–Z
    fc.integer({ min: 0x61, max: 0x7a }).map((cp) => String.fromCodePoint(cp)), // a–z
  );

/** Arbitrary for a single alnum-or-dash character (valid key body char). */
const arbKeyBodyChar = (): fc.Arbitrary<string> =>
  fc.oneof(
    arbAlpha(),
    fc.integer({ min: 0x30, max: 0x39 }).map((cp) => String.fromCodePoint(cp)), // 0–9
    fc.constant('-'),
  );

/**
 * Arbitrary for a valid config key: first char alpha, rest alnum or dash,
 * total length 1–31 (mirrors VALUELESS_KEY_RE first-capture group).
 */
const arbValidKey = (): fc.Arbitrary<string> =>
  fc
    .tuple(arbAlpha(), fc.array(arbKeyBodyChar(), { minLength: 0, maxLength: 30 }))
    .map(([first, rest]) => first + rest.join(''));

/**
 * Chars that the valueless-key grammar refuses when appended after the key
 * (inside the same line, before the implicit newline).
 */
const JUNK_CHARS = ['!', '_', '.', '+', '~', '@', '?', '$', '%', '^', '&', '*', '(', ')'];

const arbJunkChar = (): fc.Arbitrary<string> => fc.constantFrom(...JUNK_CHARS);

describe('config-read valueless key grammar properties', () => {
  describe('Given an arbitrary valid key', () => {
    describe('When parseIniSections parses [s]\\n\\t<key>\\n', () => {
      it('Then exactly one entry { key, value: null } is recorded (grammar totality)', () => {
        // Arrange + Act + Assert — fast-check invokes the predicate per sample;
        // each call wraps an arbitrary key in a section, parses, and
        // asserts exactly one valueless entry is recorded.
        fc.assert(
          fc.property(arbValidKey(), (key) => {
            const text = `[s]\n\t${key}\n`;
            const sections = parseIniSections(text);
            expect(sections).toHaveLength(1);
            const entries = sections[0]?.entries;
            expect(entries).toHaveLength(1);
            expect(entries?.[0]).toEqual({ key, value: null });
          }),
          { numRuns: 200 },
        );
      });
    });
  });

  describe('Given an arbitrary valid key with a junk character appended', () => {
    describe('When parseIniSections parses [s]\\n<key><junk>\\n', () => {
      it('Then CONFIG_PARSE_ERROR is thrown with .data.line === 2 (negative grammar)', () => {
        // Arrange + Act + Assert — fast-check invokes the predicate per sample;
        // each call builds a junk line, attempts a parse, and asserts the error.
        fc.assert(
          fc.property(arbValidKey(), arbJunkChar(), (key, junk) => {
            const text = `[s]\n${key}${junk}\n`;
            try {
              parseIniSections(text);
              return false;
            } catch (err) {
              if (!(err instanceof TsgitError)) throw err;
              expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
              expect(err.data).toMatchObject({ line: 2 });
              return true;
            }
          }),
          { numRuns: 50 },
        );
      });
    });
  });
});

/** Header text for an identity whose subsection (when present) is quote-safe. */
const headerText = (section: string, subsection: string | undefined): string => {
  if (subsection === undefined) return `[${section}]`;
  return `[${section} "${subsection}"]`;
};

/**
 * Header identities restricted to quote/backslash-free subsections so a literal
 * `[s "sub"]` round-trips without re-deriving git's subsection escaping.
 */
const arbSafeHeaderIdentity = (): ReturnType<typeof arbHeaderIdentity> =>
  arbHeaderIdentity().filter(
    ({ subsection }) => subsection === undefined || !/["\\\]\r\n#;]/.test(subsection),
  );

describe('config-read same-line and orphan grammar properties', () => {
  describe('Given an arbitrary header identity, a valid key, and a safe value', () => {
    describe('When parseIniSections parses the header with a same-line entry', () => {
      it('Then the section records the key/value (round-trip), and the no-`=` form records null', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(
            arbSafeHeaderIdentity(),
            arbConfigKey(),
            arbSafeValue(),
            ({ section, subsection }, key, value) => {
              const header = headerText(section, subsection);
              const valued = parseIniSections(`${header} ${key} = ${value}\n`);
              expect(valued).toHaveLength(1);
              expect(valued[0]).toEqual({
                section,
                subsection,
                entries: [{ key, value }],
              });
              const valueless = parseIniSections(`${header} ${key}\n`);
              expect(valueless).toHaveLength(1);
              expect(valueless[0]).toEqual({
                section,
                subsection,
                entries: [{ key, value: null }],
              });
            },
          ),
          { numRuns: 200 },
        );
      });
    });
  });

  describe('Given an arbitrary key built across the alpha/alnum-dash boundary', () => {
    describe('When parseIniSections scans it under a header', () => {
      it('Then it either records the key or throws exactly CONFIG_PARSE_ERROR (totality)', () => {
        // Arrange — partition over first-char-alpha vs the alnum-dash body set,
        // mixed with junk so both the accept and reject arms are exercised.
        const arbKeyChar = fc
          .integer({ min: 0x21, max: 0x7e })
          .map((cp) => String.fromCodePoint(cp));
        const arbScannedLine = fc
          .array(arbKeyChar, { minLength: 1, maxLength: 8 })
          .map((cs) => cs.join(''));

        // Act + Assert
        fc.assert(
          fc.property(arbScannedLine, (raw) => {
            try {
              const result = parseIniSections(`[a]\n\t${raw}\n`);
              // `raw` may itself be a valid header (e.g. `[b]`), yielding a
              // second indented section; totality only requires well-shaped
              // entries across every section, never a fixed section count.
              for (const section of result) {
                for (const entry of section.entries) {
                  expect(typeof entry.key).toBe('string');
                  expect(entry.value === null || typeof entry.value === 'string').toBe(true);
                }
              }
            } catch (err) {
              if (!(err instanceof TsgitError)) throw err;
              expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
            }
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given a parsed same-line or orphan file re-rendered to canonical form', () => {
    describe('When parseIniSections re-parses the rendering', () => {
      it('Then the section structure is stable (idempotence)', () => {
        // Arrange — a small renderer that emits the canonical `[s]\n\tkey = v`
        // (or bare orphan) shape, then proves re-parsing is a fixpoint.
        const rerender = (sections: ReturnType<typeof parseIniSections>): string =>
          sections
            .map((s) => {
              const body = s.entries
                .map((e) => (e.value === null ? `\t${e.key}\n` : `\t${e.key} = ${e.value}\n`))
                .join('');
              if (s.section === '' && s.subsection === undefined) {
                return s.entries
                  .map((e) => (e.value === null ? `${e.key}\n` : `${e.key} = ${e.value}\n`))
                  .join('');
              }
              const header =
                s.subsection === undefined ? `[${s.section}]` : `[${s.section} "${s.subsection}"]`;
              return `${header}\n${body}`;
            })
            .join('');

        const arbInput = fc.oneof(
          // same-line valued
          fc
            .tuple(arbSafeHeaderIdentity(), arbConfigKey(), arbSafeValue())
            .map(
              ([{ section, subsection }, k, v]) =>
                `${headerText(section, subsection)} ${k} = ${v}\n`,
            ),
          // bare orphan
          fc.tuple(arbConfigKey(), arbSafeValue()).map(([k, v]) => `${k} = ${v}\n`),
        );

        // Act + Assert
        fc.assert(
          fc.property(arbInput, (input) => {
            const once = parseIniSections(input);
            const twice = parseIniSections(rerender(once));
            expect(twice).toEqual(once);
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});

/**
 * Section-name characters spanning the accept grammar (letters/digits/`.`/`-`)
 * and the reject grammar (`_`/space) so a bracketed line lands on either arm.
 */
const arbSectionNameChar = (): fc.Arbitrary<string> =>
  fc.oneof(
    arbAlpha(),
    fc.integer({ min: 0x30, max: 0x39 }).map((cp) => String.fromCodePoint(cp)), // 0–9
    fc.constantFrom('.', '-', '_', ' '),
  );

describe('config-read section-name totality property', () => {
  describe('Given an arbitrary bracketed ASCII-no-NUL line `[<chars>]`', () => {
    describe('When scanHeaderPrefix and parseIniSections classify it', () => {
      it('Then it is recognised as a header OR refused with CONFIG_PARSE_ERROR, never silently section-absent', () => {
        // Arrange
        const arbBracketedLine = fc
          .array(arbSectionNameChar(), { minLength: 0, maxLength: 8 })
          .map((chars) => `[${chars.join('')}]`);

        // Act + Assert — for every sample, the disjunction must hold: a header
        // parse is the accept arm; otherwise parseIniSections must throw, so the
        // grammar is total and no bracketed line silently drops to section-absent.
        fc.assert(
          fc.property(arbBracketedLine, (line) => {
            if (scanHeaderPrefix(line).parse.kind === 'header') return;
            try {
              parseIniSections(`${line}\n`);
              return false;
            } catch (err) {
              if (!(err instanceof TsgitError)) throw err;
              expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
              return true;
            }
          }),
          { numRuns: 50 },
        );
      });
    });
  });
});

// git's boolean path narrows to a C `int`; these mirror the production
// GIT_BOOL_INT_MIN/MAX constants without importing them (module-private).
const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/** Unit factors accepted by git's boolean/integer grammar (k/K/m/M/g/G = ×1024^n). */
const UNIT_FACTORS: ReadonlyArray<{ readonly suffix: string; readonly factor: number }> = [
  { suffix: '', factor: 1 },
  { suffix: 'k', factor: 1024 },
  { suffix: 'K', factor: 1024 },
  { suffix: 'm', factor: 1024 * 1024 },
  { suffix: 'M', factor: 1024 * 1024 },
  { suffix: 'g', factor: 1024 * 1024 * 1024 },
  { suffix: 'G', factor: 1024 * 1024 * 1024 },
];

/** Unit factors whose corresponding base magnitude (`n / factor`) is an exact integer. */
const factorsDividing = (
  n: number,
): ReadonlyArray<{ readonly suffix: string; readonly factor: number }> =>
  UNIT_FACTORS.filter((u) => n % u.factor === 0);

/** Render an unsigned magnitude in the given radix, matching git's accepted literal forms. */
const renderMagnitude = (magnitude: number, radix: 'decimal' | 'octal' | 'hex'): string => {
  if (radix === 'decimal') return magnitude.toString(10);
  if (radix === 'octal') return `0${magnitude.toString(8)}`;
  return `0x${magnitude.toString(16)}`;
};

/**
 * An integer `n` in git's boolean int32 range, rendered as a literal git's grammar accepts:
 * decimal/octal/hex, an optional `+` on non-negative values, and an optional unit factor that
 * evenly divides `n` (so the rendering's magnitude, scaled, reproduces `n` exactly).
 */
const arbBooleanIntegerRendering = (): fc.Arbitrary<{
  readonly text: string;
  readonly n: number;
}> =>
  fc.integer({ min: INT32_MIN, max: INT32_MAX }).chain((n) =>
    fc
      .tuple(
        fc.constantFrom(...factorsDividing(n)),
        fc.constantFrom<'decimal' | 'octal' | 'hex'>('decimal', 'octal', 'hex'),
        fc.boolean(),
      )
      .map(([unit, radix, explicitPlus]) => {
        const base = n / unit.factor;
        const digits = renderMagnitude(Math.abs(base), radix);
        const sign = n < 0 ? '-' : explicitPlus ? '+' : '';
        return { text: `${sign}${digits}${unit.suffix}`, n };
      }),
  );

describe('config-read boolean grammar properties', () => {
  describe('Given an arbitrary ASCII string without NUL (and null)', () => {
    describe('When parseGitBoolean classifies it', () => {
      it('Then it returns a result and never throws', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(
            fc.option(
              fc.string({
                unit: fc.integer({ min: 1, max: 0x7f }).map((cp) => String.fromCodePoint(cp)),
              }),
              { nil: null },
            ),
            (value) => {
              const result = parseGitBoolean(value);
              // Falsifiable shape invariant, not a tautology: an accepting
              // parse must carry a real boolean payload, a refusing parse
              // must carry none.
              if (result.ok) {
                expect(typeof result.value).toBe('boolean');
              } else {
                expect(Object.keys(result)).toEqual(['ok']);
              }
            },
          ),
          { numRuns: 100 },
        );
      });
    });
  });

  describe(
    'Given an arbitrary integer in [-2147483648, 2147483647] rendered in decimal, octal or ' +
      'hex, with an optional sign and an optional in-range unit factor',
    () => {
      describe('When parseGitBoolean parses the rendering', () => {
        it('Then it is ok and its value is n !== 0', () => {
          // Arrange + Act + Assert — the oracle is arithmetic (n !== 0), not a
          // re-implementation of the parse.
          fc.assert(
            fc.property(arbBooleanIntegerRendering(), ({ text, n }) => {
              const result = parseGitBoolean(text);
              expect(result).toEqual({ ok: true, value: n !== 0 });
            }),
            { numRuns: 100 },
          );
        });
      });
    },
  );
});

const arbAnyCasing = (literal: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: literal.length, maxLength: literal.length })
    .map((flags) =>
      [...literal].map((ch, i) => (flags[i] ? ch.toUpperCase() : ch.toLowerCase())).join(''),
    );

describe('readConfig core line-ending keys', () => {
  const readCore = async (key: string, value: string) => {
    const ctx = createMemoryContext();
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\t${key} = ${value}\n`);
    return (await readConfig(ctx)).core;
  };

  describe.each([
    { key: 'autocrlf', field: 'autoCrlf', literal: 'input' },
    { key: 'safecrlf', field: 'safeCrlf', literal: 'warn' },
    { key: 'eol', field: 'eol', literal: 'lf' },
    { key: 'eol', field: 'eol', literal: 'crlf' },
    { key: 'eol', field: 'eol', literal: 'native' },
  ] as const)('Given $key spelled in any ASCII casing of "$literal"', ({ key, field, literal }) => {
    describe('When readConfig', () => {
      it('Then the field equals the lower-case literal', async () => {
        // Arrange
        const sut = readCore;

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbAnyCasing(literal), async (spelled) => {
            const core = await sut(key, spelled);
            expect(core?.[field]).toBe(literal);
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});

const WALK_HEADERS = ['[status]', '[diff]', '[merge]', '[Status]', '[DIFF]', '[diff "x"]'];
const WALK_KEYS = ['renames', 'renamelimit', 'RenameLimit', 'Renames', 'algorithm'];
const WALK_VALUES = ['true', 'false', 'copies', 'maybe', '5', '-1', '0', 'abc', ''];
const VALID_RENAMES = ['true', 'false', 'copies', 'copy', 'yes', 'off', '1', '0'];
const REFUSED_STATUS_RENAMES = '[status]\n\trenames = maybe\n';

/** Config lines the status walk reads, skips or refuses, in any order. */
const arbWalkLines = (): fc.Arbitrary<ReadonlyArray<string>> =>
  fc.array(
    fc.oneof(
      fc.constantFrom(...WALK_HEADERS),
      fc
        .tuple(fc.constantFrom(...WALK_KEYS), fc.constantFrom(...WALK_VALUES))
        .map(([key, value]) => `\t${key} = ${value}`),
    ),
    { maxLength: 12 },
  );

/** A config opened by a header, so every entry belongs to a section. */
const arbWalkConfig = (): fc.Arbitrary<string> =>
  fc
    .tuple(fc.constantFrom(...WALK_HEADERS), arbWalkLines())
    .map(([header, lines]) => `${[header, ...lines].join('\n')}\n`);

const arbDiffRenamesTail = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...WALK_VALUES), { maxLength: 8 })
    .map((values) => `[diff]\n${values.map((value) => `\trenames = ${value}\n`).join('')}`);

const configured = async (text: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);
  return ctx;
};

const readerVerdict = async (text: string): Promise<unknown> => {
  try {
    return await readStatusRenameConfig(await configured(text));
  } catch (err) {
    if (err instanceof TsgitError) return err.data;
    throw err;
  }
};

describe('findFirstStatusRenameRefusal composition properties', () => {
  describe('Given an arbitrary status walk config that ends in a refusal', () => {
    describe('When any lines are appended after the refusal', () => {
      it('Then the refusal is unchanged', async () => {
        // Arrange
        const sut = findFirstStatusRenameRefusal;

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbWalkConfig(), arbWalkLines(), async (prefix, tail) => {
            const refused = `${prefix}${REFUSED_STATUS_RENAMES}`;
            const before = await sut(await configured(refused));
            const after = await sut(await configured(`${refused}${tail.join('\n')}\n`));
            expect(before).toBeDefined();
            expect(after).toEqual(before);
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});

describe('walkStatusRenameSlots composition properties', () => {
  describe('Given a leading valid status.renames and arbitrary later diff.renames entries', () => {
    describe('When the walk and the reader settle the slots', () => {
      it('Then the diff.renames entries are inert', async () => {
        // Arrange
        const sut = walkStatusRenameSlots;

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...VALID_RENAMES),
            arbDiffRenamesTail(),
            async (value, tail) => {
              const lead = `[status]\n\trenames = ${value}\n`;
              const alone = await sut(await configured(lead));
              const followed = await sut(await configured(`${lead}${tail}`));
              expect(followed).toEqual(alone);
              expect(await readerVerdict(`${lead}${tail}`)).toEqual(await readerVerdict(lead));
            },
          ),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given an arbitrary status.renamelimit then -1 written to the status limit slot', () => {
    const reopened = (limit: number, next: string): string =>
      `[status]\n\trenamelimit = ${limit}\n\trenamelimit = -1\n[diff]\n\trenamelimit = ${next}\n`;

    describe('When the next diff.renamelimit holds an integer', () => {
      it('Then the slot settles as if diff.renamelimit were alone', async () => {
        // Arrange
        const sut = walkStatusRenameSlots;

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: -1000, max: 100_000 }),
            fc.integer({ min: -1000, max: 100_000 }),
            async (limit, next) => {
              const diffAlone = `[diff]\n\trenamelimit = ${next}\n`;
              const result = await sut(await configured(reopened(limit, `${next}`)));
              expect(result).toEqual(await sut(await configured(diffAlone)));
              expect(await readerVerdict(reopened(limit, `${next}`))).toEqual(
                await readerVerdict(diffAlone),
              );
            },
          ),
          { numRuns: 100 },
        );
      });
    });

    describe('When the next diff.renamelimit is not an integer', () => {
      it('Then the walk refuses diff.renamelimit at its line', async () => {
        // Arrange
        const sut = walkStatusRenameSlots;

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(fc.integer({ min: -1000, max: 100_000 }), async (limit) => {
            const result = await sut(await configured(reopened(limit, 'abc')));
            expect(result.refusal?.entry).toMatchObject({
              key: 'diff.renamelimit',
              line: 5,
              value: 'abc',
            });
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});

/** One valid entry the status walk reads, or one in a section it skips. */
interface SlotEntry {
  readonly section: 'status' | 'diff' | 'merge';
  readonly key: 'renames' | 'renamelimit';
  readonly value: string;
}

const RENAME_MODES: Readonly<Record<string, RenameDetection>> = {
  true: 'renames',
  yes: 'renames',
  '1': 'renames',
  false: 'off',
  off: 'off',
  '0': 'off',
  copies: 'copies',
  copy: 'copies',
};
const MODEL_LIMITS = ['-1', '0', '5', '200'] as const;
const LIMIT_REOPENS = -1;

const arbSlotEntry = (): fc.Arbitrary<SlotEntry> =>
  fc.oneof(
    fc.record({
      section: fc.constantFrom('status', 'diff', 'merge'),
      key: fc.constant('renames'),
      value: fc.constantFrom(...Object.keys(RENAME_MODES)),
    }),
    fc.record({
      section: fc.constantFrom('status', 'diff', 'merge'),
      key: fc.constant('renamelimit'),
      value: fc.constantFrom(...MODEL_LIMITS),
    }),
  );

const slotConfigOf = (entries: ReadonlyArray<SlotEntry>): string =>
  entries.map(({ section, key, value }) => `[${section}]\n\t${key} = ${value}\n`).join('');

const readsSlot =
  (entries: ReadonlyArray<SlotEntry>, key: SlotEntry['key']) =>
  (section: SlotEntry['section']): ReadonlyArray<string> =>
    entries.filter((entry) => entry.section === section && entry.key === key).map((e) => e.value);

/** git's mode slot: the last status.renames, else the first diff.renames. */
const modelMode = (entries: ReadonlyArray<SlotEntry>): RenameDetection | undefined => {
  const values = readsSlot(entries, 'renames');
  const chosen = values('status').at(-1) ?? values('diff')[0];
  return chosen === undefined ? undefined : RENAME_MODES[chosen];
};

/** git's limit slot: status.renamelimit always writes, diff.renamelimit only while unset or reopened by -1. */
const modelLimit = (entries: ReadonlyArray<SlotEntry>): number | undefined =>
  entries
    .filter((entry) => entry.key === 'renamelimit' && entry.section !== 'merge')
    .reduce<number | undefined>((limit, { section, value }) => {
      const open = limit === undefined || limit === LIMIT_REOPENS;
      return section === 'status' || open ? Number(value) : limit;
    }, undefined);

describe('walkStatusRenameSlots model properties', () => {
  describe('Given arbitrary valid status, diff and unrelated rename entries', () => {
    describe('When the walk and the reader settle them', () => {
      it("Then both agree with a model of git's two slots", async () => {
        // Arrange
        const sut = walkStatusRenameSlots;

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(fc.array(arbSlotEntry(), { maxLength: 10 }), async (entries) => {
            const text = slotConfigOf(entries);
            const mode = modelMode(entries);
            const limit = modelLimit(entries);
            const walk = await sut(await configured(text));
            expect(walk).toEqual({
              slots: {
                ...(mode !== undefined && { renames: mode }),
                ...(limit !== undefined && { limit }),
              },
            });
            expect(await readStatusRenameConfig(await configured(text))).toEqual({
              mode: mode ?? 'renames',
              limit: limit === undefined || limit < 0 ? undefined : limit,
            });
          }),
          { numRuns: 200 },
        );
      });
    });
  });
});
