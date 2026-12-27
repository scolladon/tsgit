/**
 * Shared fast-check generators for the config-grammar property tests:
 * printable-ASCII characters (plus TAB, LF and CR, the whitespace the grammar
 * folds) built from integer code-point ranges.
 */
import fc from 'fast-check';

export function arbConfigTextChar(): fc.Arbitrary<string> {
  return fc
    .oneof(
      fc.integer({ min: 32, max: 126 }), // printable ASCII
      fc.constant(9), // TAB
      fc.constant(10), // LF
      fc.constant(13), // CR
    )
    .map((code) => String.fromCharCode(code));
}

interface ValuePiece {
  readonly raw: string;
  readonly text: string;
  readonly isBlank: boolean;
}

const piece = (raw: string, text: string = raw): ValuePiece => ({ raw, text, isBlank: false });
const blank = (raw: string): ValuePiece => ({ raw, text: raw, isBlank: true });

/** What git reads of the pieces: no blank before the first character nor after the last piece. */
const readOf = (pieces: ReadonlyArray<ValuePiece>): string => {
  const kept = pieces.slice(0, pieces.map(({ isBlank }) => isBlank).lastIndexOf(false) + 1);
  const text = kept.reduce(
    (read, { text: next, isBlank }) => (isBlank && read === '' ? read : read + next),
    '',
  );
  return text.split('\0')[0] as string;
};

/** The raw text of an unquoted value, its line end included, and the value git reads from it. */
export const arbWrittenValue = (): fc.Arbitrary<{ readonly raw: string; readonly read: string }> =>
  fc
    .tuple(
      fc.array(
        fc.constantFrom(
          ...['a', 'b', '\0'].map((raw) => piece(raw)),
          ...[' ', '\t', '\r'].map(blank),
          piece('\\t', '\t'),
          piece('\\\\', '\\'),
          piece('\\\n', ''),
          piece('\\\r\n', ''),
        ),
        { maxLength: 8 },
      ),
      fc.constantFrom('\n', '\r\n', ' ; c\n', ''),
    )
    .map(([pieces, end]) => ({
      raw: pieces.map(({ raw }) => raw).join('') + end,
      read: readOf(pieces),
    }));
