/** The placeholder values git substitutes into a merge-driver command. */
export interface DriverPlaceholders {
  /** `%O` — the ancestor (base) version's temp path. */
  readonly O: string;
  /** `%A` — the current (ours) version's temp path, also the output file. */
  readonly A: string;
  /** `%B` — the other (theirs) version's temp path. */
  readonly B: string;
  /** `%L` — the conflict-marker length. */
  readonly L: string;
  /** `%P` — the pathname the merged result is stored at. */
  readonly P: string;
  /** `%S` — the ancestor (base) version's conflict label. */
  readonly S: string;
  /** `%X` — the current (ours) version's conflict label. */
  readonly X: string;
  /** `%Y` — the other (theirs) version's conflict label. */
  readonly Y: string;
}

/** git's `sq_quote_buf`: one single-quoted shell word, `'` and `!` closed, backslash-escaped and reopened. */
const shellQuote = (value: string): string =>
  `'${value.replace(/['!]/g, (special) => `'\\${special}'`)}'`;

const substituteOne = (code: string, values: DriverPlaceholders): string => {
  switch (code) {
    case 'O':
      return values.O;
    case 'A':
      return values.A;
    case 'B':
      return values.B;
    case 'L':
      return values.L;
    case 'P':
      return shellQuote(values.P);
    case 'S':
      return shellQuote(values.S);
    case 'X':
      return shellQuote(values.X);
    case 'Y':
      return shellQuote(values.Y);
    case '%':
      return '%';
    default:
      return `%${code}`; // unknown placeholder — emitted literally, git-lenient
  }
};

/**
 * Substitute `%O %A %B %L %P %S %X %Y` and `%%` in a merge-driver command
 * template. As in git's `ll_ext_merge`, the path and the three labels are
 * single-quoted for the shell while the temp paths and the marker length go in
 * raw; an unknown `%x` and a dangling trailing `%` are emitted literally.
 */
export const substituteDriverPlaceholders = (
  template: string,
  values: DriverPlaceholders,
): string => {
  let out = '';
  let i = 0;
  while (i < template.length) {
    const ch = template[i] as string;
    if (ch !== '%') {
      out += ch;
      i += 1;
      continue;
    }
    const next = template[i + 1];
    if (next === undefined) {
      out += '%';
      i += 1;
      continue;
    }
    out += substituteOne(next, values);
    i += 2;
  }
  return out;
};
