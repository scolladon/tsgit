/**
 * Parse `.gitmodules` text into submodule rows, in file order. Reuses the
 * `config-read` INI tokenizer (the `.gitmodules` grammar is git-config INI,
 * R-086) and the domain name-safety guard; unsafe-named sections are dropped.
 * Consumed by both the read-side walk (indexing rows by `path`) and the write
 * verbs (`init`/`sync`/`deinit`, iterating rows by `path`/`name`). The text
 * holds an escape for each byte that is not UTF-8, as config text does.
 */
import { configMissingValue } from '../../domain/commands/error.js';
import { lossyView } from '../../domain/objects/encoding.js';
import { isUnsafeSubmoduleName } from '../../domain/submodule/name.js';
import { parseUpdateMode } from '../../domain/submodule/update-mode.js';
import { tokenizeConfig } from './config-read.js';

const GITMODULES_SOURCE = '.gitmodules';

/** The keys git refuses to read without a value. */
const VALUED_KEYS: ReadonlySet<string> = new Set(['path', 'url', 'update', 'branch', 'ignore']);

/** A key that stands without the value it needs, and its line. */
interface MissingValue {
  readonly key: string;
  readonly line: number;
}

/** What every `[submodule "<name>"]` section of one name gives together, reduced to the keys the write/read paths consume. */
export interface GitmodulesRow extends SubmoduleKeys {
  readonly name: string;
  /** Set on a name git does not find at the path it holds: {@link gitmodulesRowAt} passes over it. */
  readonly displaced?: true;
}

interface SubmoduleKeys {
  /** Spelled as the index and the trees spell a path: U+FFFD where its bytes are not UTF-8. */
  readonly path?: string;
  readonly url?: string;
  readonly update?: string;
  readonly branch?: string;
  readonly ignore?: string;
  /** The key that ends the reading of the file in this row; only a working file says it. */
  readonly missingValue?: MissingValue;
}

/** git dies on the first mode it refuses, whatever the file says later. */
const settledUpdate = (known: string | undefined, next: string): string =>
  known !== undefined && parseUpdateMode(known) === undefined ? known : next;

/** One key of a named submodule section, folded, with its line. */
interface NamedEntry {
  readonly name: string;
  readonly key: string;
  readonly value: string | null;
  readonly line: number;
}

/** git's `looks_like_command_line_option`: it passes over a path or a url that a tool would take for an option. */
const looksLikeOption = (key: string, value: string): boolean =>
  (key === 'path' || key === 'url') && value.startsWith('-');

const mergeKey = (acc: SubmoduleKeys, { key, value }: NamedEntry): SubmoduleKeys => {
  if (value === null || looksLikeOption(key, value)) return acc;
  if (key === 'path') return { ...acc, path: lossyView(value) };
  if (key === 'url') return { ...acc, url: value };
  if (key === 'update') return { ...acc, update: settledUpdate(acc.update, value) };
  if (key === 'branch') return { ...acc, branch: value };
  if (key === 'ignore') return { ...acc, ignore: value };
  return acc;
};

const missingValueOf = ({ name, key, value, line }: NamedEntry): MissingValue | undefined =>
  value === null && VALUED_KEYS.has(key) ? { key: `submodule.${name}.${key}`, line } : undefined;

/** The name of a section that describes a submodule; `undefined` for any other, and for a name git drops. */
const submoduleNameOf = (section: string, subsection: string | undefined): string | undefined => {
  // Section names are matched case-insensitively, as git does — `[Submodule
  // "libs/foo"]` is the same section as `[submodule "libs/foo"]`. The
  // subsection stays case-sensitive, also as git does.
  if (section.toLowerCase() !== 'submodule' || subsection === undefined) return undefined;
  return isUnsafeSubmoduleName(subsection) ? undefined : subsection;
};

/** What the named sections of the file say, in file order; a section without a key says nothing. */
const namedEntriesOf = (text: string): ReadonlyArray<NamedEntry> => {
  const entries: NamedEntry[] = [];
  let name: string | undefined;
  for (const token of tokenizeConfig(text, GITMODULES_SOURCE)) {
    if (token.kind === 'header') name = submoduleNameOf(token.section, token.subsection);
    if (token.kind !== 'entry' || name === undefined) continue;
    const { value, startLine } = token;
    entries.push({ name, key: token.key.toLowerCase(), value, line: startLine + 1 });
  }
  return entries;
};

/** git drops the record of the path a name leaves, whichever name took that path last. */
const recordMove = (
  nameAt: Map<string, string>,
  name: string,
  { path: left }: SubmoduleKeys,
  { path: taken }: SubmoduleKeys,
): void => {
  if (left !== undefined) nameAt.delete(left);
  if (taken !== undefined) nameAt.set(taken, name);
};

const rowOf = (
  name: string,
  keys: SubmoduleKeys,
  nameAt: ReadonlyMap<string, string>,
): GitmodulesRow => {
  const isFound = keys.path === undefined || nameAt.get(keys.path) === name;
  return isFound ? { name, ...keys } : { name, ...keys, displaced: true };
};

/**
 * The rows of the working file, one per name in file order, holding the last value the file gives
 * each key. Beside the names, git records which one it finds at a path: a row says when that is
 * not its own. The reading ends at a key without the value it needs, which its row tells:
 * {@link assertValuesPresent} refuses it.
 */
export const parseWorkingGitmodules = (text: string): ReadonlyArray<GitmodulesRow> => {
  const keysOf = new Map<string, SubmoduleKeys>();
  const nameAt = new Map<string, string>();
  for (const entry of namedEntriesOf(text)) {
    const known = keysOf.get(entry.name) ?? {};
    const missingValue = missingValueOf(entry);
    if (missingValue !== undefined) {
      keysOf.set(entry.name, { ...known, missingValue });
      break;
    }
    const keys = mergeKey(known, entry);
    if (entry.key === 'path' && keys !== known) recordMove(nameAt, entry.name, known, keys);
    keysOf.set(entry.name, keys);
  }
  return [...keysOf].map(([name, keys]) => rowOf(name, keys, nameAt));
};

/** The rows of a recorded `.gitmodules`: git keeps what it read before a key without a value, and goes on. */
export const parseGitmodules = (text: string): ReadonlyArray<GitmodulesRow> =>
  parseWorkingGitmodules(text).map(({ missingValue: _, ...row }) => row);

/** Refuse a file whose reading ended at a key without a value. */
export const assertValuesPresent = (rows: ReadonlyArray<GitmodulesRow>): void => {
  const missing = rows.find((row) => row.missingValue !== undefined)?.missingValue;
  if (missing !== undefined) {
    throw configMissingValue(missing.key, GITMODULES_SOURCE, missing.line);
  }
};

const isFoundAtPath = (row: GitmodulesRow): boolean => row.displaced !== true;

/** The row git finds at a path: that of the name which took it last, unless a name has left it since. */
export const gitmodulesRowAt = (
  rows: ReadonlyArray<GitmodulesRow>,
  path: string,
): GitmodulesRow | undefined => rows.find((row) => row.path === path && isFoundAtPath(row));

/** {@link gitmodulesRowAt} of every path at once. */
export const gitmodulesRowsByPath = (
  rows: ReadonlyArray<GitmodulesRow>,
): ReadonlyMap<string | undefined, GitmodulesRow> =>
  new Map(rows.filter(isFoundAtPath).map((row) => [row.path, row]));
