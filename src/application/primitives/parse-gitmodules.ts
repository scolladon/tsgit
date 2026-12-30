/**
 * Parse `.gitmodules` text into submodule rows, in file order. Reuses the
 * `config-read` INI tokenizer (the `.gitmodules` grammar is git-config INI,
 * R-086) and the domain name-safety guard; unsafe-named sections are dropped.
 * Consumed by both the read-side walk (indexing rows by `path`) and the write
 * verbs (`init`/`sync`/`deinit`, iterating rows by `path`/`name`). The text
 * holds an escape for each byte that is not UTF-8, as config text does.
 */
import { lossyView } from '../../domain/objects/encoding.js';
import { isUnsafeSubmoduleName } from '../../domain/submodule/name.js';
import { parseUpdateMode } from '../../domain/submodule/update-mode.js';
import { type IniSection, parseIniSections } from './config-read.js';

/** What every `[submodule "<name>"]` section of one name gives together, reduced to the keys the write/read paths consume. */
export interface GitmodulesRow {
  readonly name: string;
  /** Spelled as the index and the trees spell a path: U+FFFD where its bytes are not UTF-8. */
  readonly path?: string;
  readonly url?: string;
  readonly update?: string;
  readonly branch?: string;
  readonly ignore?: string;
}

interface SubmoduleKeys {
  readonly path?: string;
  readonly url?: string;
  readonly update?: string;
  readonly branch?: string;
  readonly ignore?: string;
}

/** git dies on the first mode it refuses, whatever the file says later. */
const settledUpdate = (known: string | undefined, next: string): string =>
  known !== undefined && parseUpdateMode(known) === undefined ? known : next;

interface GitmodulesEntry {
  readonly key: string;
  readonly value: string;
}

/** git's `looks_like_command_line_option`: it passes over a path or a url that a tool would take for an option. */
const looksLikeOption = ({ key, value }: GitmodulesEntry): boolean =>
  (key === 'path' || key === 'url') && value.startsWith('-');

/** The entries of a section that say something, their keys folded: a valueless key is treated as absent. */
const readableEntries = ({ entries }: IniSection): ReadonlyArray<GitmodulesEntry> =>
  entries
    .flatMap(({ key, value }) => (value === null ? [] : [{ key: key.toLowerCase(), value }]))
    .filter((entry) => !looksLikeOption(entry));

const mergeKey = (acc: SubmoduleKeys, { key, value }: GitmodulesEntry): SubmoduleKeys => {
  if (key === 'path') return { ...acc, path: lossyView(value) };
  if (key === 'url') return { ...acc, url: value };
  if (key === 'update') return { ...acc, update: settledUpdate(acc.update, value) };
  if (key === 'branch') return { ...acc, branch: value };
  if (key === 'ignore') return { ...acc, ignore: value };
  return acc;
};

/** The name of a section that describes a submodule; `undefined` for any other, and for a name git drops. */
const submoduleNameOf = ({ section, subsection }: IniSection): string | undefined => {
  // Section names are matched case-insensitively, as git does — `[Submodule
  // "libs/foo"]` is the same section as `[submodule "libs/foo"]`. The
  // subsection stays case-sensitive, also as git does.
  if (section.toLowerCase() !== 'submodule' || subsection === undefined) return undefined;
  return isUnsafeSubmoduleName(subsection) ? undefined : subsection;
};

/**
 * One row per name, holding the last value the file gives each key. The rows come in the order
 * in which the names took their path, so that the last row at a path is the name git finds there.
 */
export const parseGitmodules = (text: string): ReadonlyArray<GitmodulesRow> => {
  const keysOf = new Map<string, SubmoduleKeys>();
  for (const section of parseIniSections(text, '.gitmodules')) {
    const name = submoduleNameOf(section);
    if (name === undefined) continue;
    const entries = readableEntries(section);
    const keys = entries.reduce(mergeKey, keysOf.get(name) ?? {});
    if (entries.some(({ key }) => key === 'path')) keysOf.delete(name);
    keysOf.set(name, keys);
  }
  return [...keysOf].map(([name, keys]) => ({ name, ...keys }));
};

/** The row git finds at a path: that of the name which took it last. */
export const gitmodulesRowAt = (
  rows: ReadonlyArray<GitmodulesRow>,
  path: string,
): GitmodulesRow | undefined => rows.filter((row) => row.path === path).at(-1);
