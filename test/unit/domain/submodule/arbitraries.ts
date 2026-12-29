import fc from 'fast-check';

// A path segment: non-empty ASCII without NUL, '/', or ':' (the chars that
// drive component boundaries) — exercises the resolver over its safe subset.
const arbSegment = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom('a', 'b', 'super.git', 'x', 'sub', '.git', 'A', '_'), {
      minLength: 1,
      maxLength: 1,
    })
    .map((parts) => parts.join(''));

const joinSegments = (segment: fc.Arbitrary<string>, max: number): fc.Arbitrary<string> =>
  fc.array(segment, { minLength: 1, maxLength: max }).map((parts) => parts.join('/'));

const arbSegments = (max: number): fc.Arbitrary<string> => joinSegments(arbSegment(), max);

/** Any control character but NUL, DEL included. */
export const arbControlChar = (): fc.Arbitrary<string> =>
  fc
    .oneof(fc.integer({ min: 0x01, max: 0x1f }), fc.constant(0x7f))
    .map((code) => String.fromCharCode(code));

/** Puts `char` inside or after `text`, never before its first character. */
const putAfterStart = (text: string, char: string, seed: number): string => {
  const at = 1 + (seed % text.length);
  return `${text.slice(0, at)}${char}${text.slice(at)}`;
};

const arbNameSegment = (): fc.Arbitrary<string> =>
  fc.oneof(
    arbSegment(),
    fc
      .tuple(
        arbSegment(),
        arbControlChar().filter((char) => char !== '\n'),
        fc.nat(),
      )
      .map(([segment, char, seed]) => putAfterStart(segment, char, seed)),
  );

/**
 * A `/`-joined submodule name or path that passes `isUnsafeSubmoduleName`: 1–4
 * non-empty, non-`.`/`..` segments with no leading/trailing slash, some holding a
 * control character other than NUL and LF. Drives the gitlink-path algebra over
 * its declared safe subset.
 */
export const arbSafeSubmoduleName = (max = 4): fc.Arbitrary<string> =>
  joinSegments(arbNameSegment(), max);

/** A safe name of letter segments with one control character, not NUL, in or after a segment. */
export const arbNameWithControlChar = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.array(fc.constantFrom('a', 'lib', 'Icon', 'sub'), { minLength: 1, maxLength: 4 }),
      arbControlChar(),
      fc.nat(),
      fc.nat(),
    )
    .map(([segments, char, which, seed]) =>
      segments
        .map((segment, index) =>
          index === which % segments.length ? putAfterStart(segment, char, seed) : segment,
        )
        .join('/'),
    );

/** A non-relative base: absolute path, https URL, or scp-style URL. */
export const arbNonRelativeBase = (): fc.Arbitrary<string> =>
  fc.oneof(
    arbSegments(4).map((p) => `/${p}`),
    arbSegments(4).map((p) => `https://h.x/${p}`),
    arbSegments(4).map((p) => `git@h.x:${p}`),
  );

/** A relative submodule url: one or more `./` / `../` prefixes plus a tail. */
export const arbRelativeUrl = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.array(fc.constantFrom('./', '../'), { minLength: 1, maxLength: 3 }).map((p) => p.join('')),
      arbSegment(),
    )
    .map(([prefix, tail]) => `${prefix}${tail}`);

/** An absolute / remote url that must be returned verbatim. */
export const arbVerbatimUrl = (): fc.Arbitrary<string> =>
  fc.oneof(
    arbSegments(3).map((p) => `https://other/${p}`),
    arbSegments(3).map((p) => `git@other:${p}`),
    arbSegments(3).map((p) => `/abs/${p}`),
  );
