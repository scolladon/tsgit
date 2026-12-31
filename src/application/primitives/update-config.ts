/**
 * Targeted `.git/config` writer: entry-level surgery that preserves comments,
 * blank lines, key order, casing of unrelated keys, and every other section
 * byte-for-byte. Writes one `key = value` per call under any
 * `[section]` / `[section "subsection"]`.
 *
 * @writes
 *   surface: config
 *   kind:    readback-only
 *   format:  git-config-text
 */
import type { ConfigScope, ParsedConfigKey } from '../../domain/commands/config-key.js';
import { parseConfigKey } from '../../domain/commands/config-key.js';
import {
  configInvalidFile,
  configMultipleValues,
  configValueInvalid,
} from '../../domain/commands/error.js';
import { type EntrySelection, eventsOf, selectedCount } from '../../domain/config/config-events.js';
import { removeEntriesAmong, removeEntriesInText } from '../../domain/config/remove-entry.js';
import {
  type EntryLines,
  insertEntryInText,
  setEntryAmong,
  setEntryInText,
} from '../../domain/config/write-entry.js';
import { TsgitError } from '../../domain/error.js';
import type { Context } from '../../ports/context.js';
import { type ConfigToken, parseIniSections } from './config-read.js';
import { resolveConfigScopePath } from './config-scoped-read.js';
import { collectValues, qualifyKey } from './internal/config-key.js';
import { changeConfigFile, editConfigFile } from './internal/config-lock.js';
import {
  rejectControlChars,
  rejectEmptyPlainSection,
  rejectSection,
  rejectSubsection,
  rejectValueControlChars,
  renderEntry,
  renderSectionHeader,
} from './internal/config-write-shared.js';
import { commonGitDir } from './path-layout.js';

import {
  rawSectionName,
  removeConfigSectionInText,
  renameConfigSectionInText,
} from './update-config-sections.js';

export { renderSectionHeader } from './internal/config-write-shared.js';
export {
  parseNewSectionName,
  rawSectionName,
  removeConfigSection,
  removeConfigSectionInText,
  renameConfigSection,
  renameConfigSectionInText,
} from './update-config-sections.js';

/** Section/subsection identity for token-based section matching. */
interface SectionTarget {
  readonly sectionLc: string;
  readonly subsection: string | undefined;
}

/** Builds a target with the section needle lowered once, not per header token. */
const makeTarget = (section: string, subsection: string | undefined): SectionTarget => ({
  sectionLc: section.toLowerCase(),
  subsection,
});

type HeaderToken = Extract<ConfigToken, { kind: 'header' }>;

/**
 * True when `header` token matches `target`: case-insensitive section
 * (entry writes only — section ops match raw names case-sensitively) and
 * strict subsection identity — `undefined` matches only plain `[s]` headers,
 * `''` only explicitly empty `[s ""]` ones, never each other.
 */
const matchesTarget = (header: HeaderToken, target: SectionTarget): boolean => {
  if (header.section.toLowerCase() !== target.sectionLc) return false;
  return header.subsection === target.subsection;
};

interface NewEntry {
  readonly section: string;
  readonly subsection?: string | undefined;
  readonly key: string;
  readonly value: string;
}

/** The lines a write may add; each refusal of a part that cannot be written comes first. */
const entryLines = ({ section, subsection, key, value }: NewEntry): EntryLines => {
  rejectSection(section);
  rejectEmptyPlainSection(section, subsection);
  rejectControlChars('key', key);
  rejectValueControlChars(value);
  if (subsection !== undefined) rejectSubsection(subsection);
  return { header: renderSectionHeader(section, subsection), entry: renderEntry(key, value) };
};

/** Refuses the name of an entry no config can hold. */
const rejectEntryName = (section: string, subsection: string | undefined, key: string): void => {
  rejectSection(section);
  if (subsection !== undefined) rejectSubsection(subsection);
  rejectControlChars('key', key);
};

/** The entries of `key` in the section, whatever the case of the key. */
const entriesOf = (
  section: string,
  subsection: string | undefined,
  key: string,
): EntrySelection => {
  const target = makeTarget(section, subsection);
  const keyLc = key.toLowerCase();
  return {
    inSection: (header) => matchesTarget(header, target),
    hasKey: (candidate) => candidate.toLowerCase() === keyLc,
  };
};

/**
 * Set `key` under `[section]` / `[section "subsection"]`, preserving every
 * other byte verbatim.
 *
 * - existing section with that key ⇒ the first match is replaced by a single
 *   canonical `\t<key> = <value>` line;
 * - existing section without that key ⇒ a `\t<key> = <value>` line is inserted
 *   right after the last entry of the last matching block, or after its header;
 *   what follows the header on its line goes to a line after the entry;
 * - no such section ⇒ `[section]\n\t<key> = <value>\n` is appended.
 */
export const setConfigEntryInText = (
  text: string,
  section: string,
  subsection: string | undefined,
  key: string,
  value: string,
): string => {
  const lines = entryLines({ section, subsection, key, value });
  return setEntryInText(text, entriesOf(section, subsection, key), lines);
};

/** `setConfigEntryInText` bound to the `[core]` section — kept for legacy callers. */
export const setCoreConfigEntryInText = (text: string, key: string, value: string): string =>
  setConfigEntryInText(text, 'core', undefined, key, value);

/**
 * Remove every entry span for `key` from the section
 * `[section]` / `[section "subsection"]`. No-op when the section or key
 * is absent. Mirrors `git config --unset-all`: when the key appears more
 * than once (e.g. multiple `fetch =` lines), every occurrence and its full
 * backslash-continuation span is removed.
 *
 * A header left without entries goes too, blank lines around it included, unless
 * a comment that may be about the section stands near it: right before the
 * header, on its line, or after the removed entry. The headers of one section
 * that follow each other count as one.
 */
export const removeConfigEntry = (
  text: string,
  section: string,
  subsection: string | undefined,
  key: string,
  source?: string,
): string => {
  rejectEntryName(section, subsection, key);
  return removeEntriesInText(text, entriesOf(section, subsection, key), source);
};

/** One `key = value` write under `[section]` / `[section "subsection"]`. */
export interface ConfigEntry {
  readonly section: string;
  readonly subsection?: string;
  readonly key: string;
  readonly value: string;
}

/**
 * Set `entries` one after the other in the config file at `path`, under its
 * lock — the caller's key casing is kept. A missing file is treated as `''`.
 * A key held several times refuses as in `updateConfigOperations`.
 */
export const updateConfigFileEntries = async (
  ctx: Context,
  path: string,
  entries: ReadonlyArray<ConfigEntry>,
): Promise<void> => {
  const ops = entries.map((entry): ConfigOperation => ({ kind: 'set', ...entry }));
  await applyOperationsToFile(ctx, path, ops);
};

/** `updateConfigFileEntries` on the file `resolveConfigScopePath(ctx, scope)` names. */
export const updateScopedConfigEntries = async (
  ctx: Context,
  scope: ConfigScope,
  entries: ReadonlyArray<ConfigEntry>,
): Promise<void> => {
  await updateConfigFileEntries(ctx, await resolveConfigScopePath(ctx, scope), entries);
};

/** Fold `entries` into `${commonGitDir}/config`. */
export const updateConfigEntries = async (
  ctx: Context,
  entries: ReadonlyArray<ConfigEntry>,
): Promise<void> => {
  await updateConfigFileEntries(ctx, `${commonGitDir(ctx)}/config`, entries);
};

/** Fold a batch of `[core]` `key = value` writes via `updateConfigEntries`. */
export const updateCoreConfig = async (
  ctx: Context,
  entries: Record<string, string>,
): Promise<void> => {
  await updateConfigEntries(
    ctx,
    Object.entries(entries).map(([key, value]) => ({ section: 'core', key, value })),
  );
};

/**
 * One change of a batch, of any kind: the changes are folded in order over the
 * text read under the lock, and written once.
 */
export type ConfigOperation =
  | {
      readonly kind: 'set';
      readonly section: string;
      readonly subsection?: string;
      readonly key: string;
      readonly value: string;
      /** A key held several times is left as it stands, with a warning, instead of refused. */
      readonly whenDoubled?: 'keep';
    }
  | {
      /**
       * Insert a fresh `key = value` line at the end of the last matching
       * section block WITHOUT replacing any existing entry with the same key.
       * Use for multi-value keys (`fetch`) where every call must yield an
       * additional line.
       */
      readonly kind: 'appendEntry';
      readonly section: string;
      readonly subsection?: string;
      readonly key: string;
      readonly value: string;
    }
  | {
      /**
       * Remove every entry span for `key` from the section, and the header git
       * drops with them. Delegates to `removeConfigEntry`.
       */
      readonly kind: 'removeEntry';
      readonly section: string;
      readonly subsection?: string;
      readonly key: string;
      /** A key held several times is left as it stands, with a warning, instead of removed. */
      readonly whenDoubled?: 'keep';
    }
  | { readonly kind: 'removeSection'; readonly section: string; readonly subsection?: string }
  | {
      readonly kind: 'renameSection';
      readonly section: string;
      readonly from: string;
      readonly to: string;
    };

export const applyConfigOpInText = (text: string, op: ConfigOperation): string =>
  operationInText(text, op);

/** `applyConfigOpInText` on the text of the file `source`, which a parse error names. */
const operationInText = (text: string, op: ConfigOperation, source?: string): string => {
  if (op.kind === 'set') {
    return setConfigEntryInText(text, op.section, op.subsection, op.key, op.value);
  }
  if (op.kind === 'appendEntry') {
    return appendConfigEntry(text, op.section, op.subsection, op.key, op.value, source);
  }
  if (op.kind === 'removeEntry') {
    return removeConfigEntry(text, op.section, op.subsection, op.key, source);
  }
  if (op.kind === 'removeSection') {
    return removeConfigSectionInText(
      text,
      rawSectionName({ section: op.section, subsection: op.subsection }),
    );
  }
  return renameConfigSectionInText(
    text,
    rawSectionName({ section: op.section, subsection: op.from }),
    {
      section: op.section,
      subsection: op.to,
    },
  );
};

/**
 * Insert a fresh `\tkey = value` line at the end of the LAST matching block
 * (never replaces an existing entry). Preserves insertion order across
 * repeated `appendEntry` calls — `fetch = A` followed by `fetch = B`
 * produces `A` then `B`. Creates the section if absent.
 */
export const appendConfigEntry = (
  text: string,
  section: string,
  subsection: string | undefined,
  key: string,
  value: string,
  source?: string,
): string => {
  const lines = entryLines({ section, subsection, key, value });
  return insertEntryInText(text, entriesOf(section, subsection, key).inSection, lines, source);
};

/** A key the file holds more than once, under the name git reports it by. */
interface SeveralHeld {
  readonly key: string;
  readonly count: number;
}

interface FoldedOperations {
  readonly text: string;
  readonly kept: ReadonlyArray<SeveralHeld>;
  readonly refusal?: TsgitError;
}

/** An operation that puts one value at stake, so a key held several times stops it. */
type OneValueOperation = Extract<ConfigOperation, { kind: 'set' | 'removeEntry' }>;

/** A plain removal takes every value, so it is none of them. */
const writesOneValue = (op: ConfigOperation): op is OneValueOperation =>
  op.kind === 'set' || (op.kind === 'removeEntry' && op.whenDoubled === 'keep');

const foldDoubled = (
  state: FoldedOperations,
  { section, subsection, key, whenDoubled }: OneValueOperation,
  count: number,
): FoldedOperations => {
  const held = { key: qualifyKey({ section, subsection, entries: [] }, key), count };
  if (whenDoubled === 'keep') return { ...state, kept: [...state.kept, held] };
  return { ...state, refusal: configMultipleValues(held.key, count, 'overwrite') };
};

/** One scan of the text both counts the values of the key and places the write. */
const foldOneValue = (
  state: FoldedOperations,
  op: OneValueOperation,
  path: string,
): FoldedOperations => {
  const { text } = state;
  const events = eventsOf(text, entriesOf(op.section, op.subsection, op.key), path);
  const count = selectedCount(events);
  if (count > 1) return foldDoubled(state, op, count);
  if (op.kind === 'set') return { ...state, text: setEntryAmong(text, events, entryLines(op)) };
  rejectEntryName(op.section, op.subsection, op.key);
  return { ...state, text: removeEntriesAmong(text, events) };
};

const foldOperation = (
  state: FoldedOperations,
  op: ConfigOperation,
  path: string,
): FoldedOperations => {
  if (state.refusal !== undefined) return state;
  if (writesOneValue(op)) return foldOneValue(state, op, path);
  return { ...state, text: operationInText(state.text, op, path) };
};

/**
 * `ops` one after the other, as git writes them: the first refusal ends the run. A write that makes
 * the text unreadable for the next one throws instead, so that such a text never reaches the file.
 */
const foldOperations = (
  original: string,
  path: string,
  ops: ReadonlyArray<ConfigOperation>,
): FoldedOperations => {
  parseIniSectionsForWrite(original, path);
  const untouched: FoldedOperations = { text: original, kept: [] };
  return ops.reduce((state, op) => foldOperation(state, op, path), untouched);
};

/** What came before a refusal is written; a refusal of the first change leaves the file alone. */
const applyOperationsToFile = async (
  ctx: Context,
  path: string,
  ops: ReadonlyArray<ConfigOperation>,
  settings: Context = ctx,
): Promise<void> => {
  const change = (original: string) => {
    const { text, kept, refusal } = foldOperations(original, path, ops);
    return { after: refusal !== undefined && text === original ? undefined : text, kept, refusal };
  };
  const { kept, refusal } = await changeConfigFile(ctx, path, change, settings);
  for (const held of kept) {
    ctx.logger?.warn?.('config key holds several values and is left as it stands', { ...held });
  }
  if (refusal !== undefined) throw refusal;
};

/**
 * Apply a sequence of mixed ops to `${commonGitDir}/config` (missing → `''`),
 * in one write. A `set` of a key held several times throws
 * `CONFIG_MULTIPLE_VALUES` with `requested: 'overwrite'`, after writing what
 * the operations before it changed. `settings` is the repository whose lock
 * timeout counts.
 */
export const updateConfigOperations = async (
  ctx: Context,
  ops: ReadonlyArray<ConfigOperation>,
  settings: Context = ctx,
): Promise<void> => {
  await applyOperationsToFile(ctx, `${commonGitDir(ctx)}/config`, ops, settings);
};

/**
 * Validate a value-side string before writing. Rejects only NUL (`\0`) — it
 * has no canonical-git escape and cannot be represented in a config value.
 * CR, C0 controls, and DEL are accepted: CR triggers quoting and passes through
 * raw; C0/DEL are written verbatim (git accepts any byte except NUL).
 */
const assertValueSafe = (key: string, value: string): void => {
  // Stryker disable next-line EqualityOperator: equivalent — at i === value.length, charCodeAt returns NaN (never === 0), so the extra iteration cannot throw; identical outcome.
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) === 0) {
      throw configValueInvalid(key, i);
    }
  }
};

/**
 * `parseIniSections` for write paths: a `CONFIG_PARSE_ERROR` carrying
 * `partialSectionName` means the file has a malformed quoted-subsection
 * header — git refuses the write with `invalid section name`, so it is
 * translated to `CONFIG_INVALID_FILE { sectionName, source }`. Value
 * malformations (no `partialSectionName`) propagate unchanged so callers
 * see git's read-shape error; all other exceptions propagate as-is.
 * Callers that only need the validation discard the result.
 */
const parseIniSectionsForWrite = (
  text: string,
  path: string,
): ReturnType<typeof parseIniSections> => {
  try {
    return parseIniSections(text, path);
  } catch (err) {
    if (
      err instanceof TsgitError &&
      err.data.code === 'CONFIG_PARSE_ERROR' &&
      err.data.partialSectionName !== undefined
    ) {
      throw configInvalidFile(err.data.partialSectionName, path);
    }
    throw err;
  }
};

/**
 * Write a single `key = value` entry into the config file for the given scope
 * (default `'local'`). Re-runs of the same call with a different value
 * overwrite the existing entry in place (preserving comments and surrounding
 * content). A key held several times is not overwritten: throws
 * `CONFIG_MULTIPLE_VALUES` with `requested: 'overwrite'`. The key is validated
 * via `parseConfigKey` (throws `CONFIG_KEY_INVALID` on a malformed input) and
 * the value by `assertValueSafe` (throws `CONFIG_VALUE_INVALID` on a banned
 * control char) BEFORE any I/O — a rejected input never touches the file system.
 *
 * The branding on `ConfigKey` is enforced at the type level; this primitive
 * accepts a raw string and parses it internally so it can be used directly
 * from porcelain wrappers that hold un-branded callers' input.
 */
export const setConfigEntry = async ({
  ctx,
  key,
  value,
  scope,
}: {
  readonly ctx: Context;
  readonly key: string;
  readonly value: string;
  readonly scope?: ConfigScope;
}): Promise<void> => {
  const parsed = parseConfigKey(key);
  assertValueSafe(key, value);
  const targetScope: ConfigScope = scope ?? 'local';
  const path = await resolveConfigScopePath(ctx, targetScope);
  await editConfigFile(ctx, path, (text) => {
    const { length } = collectValues(parseIniSectionsForWrite(text, path), parsed);
    if (length > 1) throw configMultipleValues(key, length, 'overwrite', targetScope);
    return setConfigEntryInText(text, parsed.section, parsed.subsection, parsed.name, value);
  });
};

/** What a key held several times gets. */
type SeveralValues = 'refuse' | 'remove';

/** The key to remove, as given and parsed, and where. */
interface ValueRemoval {
  readonly key: string;
  readonly parsed: ParsedConfigKey;
  readonly scope: ConfigScope;
  readonly path: string;
  readonly several: SeveralValues;
}

/** The text without the key, and the values it held, in file order. */
const withoutValues = (
  text: string,
  { key, parsed, scope, path, several }: ValueRemoval,
): { readonly after: string | undefined; readonly values: ReadonlyArray<string | null> } => {
  const matches = collectValues(parseIniSectionsForWrite(text, path), parsed);
  const values = matches.map((match) => match.value);
  if (values.length === 0) return { after: undefined, values };
  if (values.length > 1 && several === 'refuse') {
    throw configMultipleValues(key, values.length, 'remove', scope);
  }
  const { section, subsection, name } = parsed;
  return { after: removeConfigEntry(text, section, subsection, name), values };
};

/** Removes the values of `key` and answers them; none when the key was absent. */
export const removeConfigValues = async ({
  ctx,
  key,
  scope = 'local',
  several,
  settings,
}: {
  readonly ctx: Context;
  readonly key: string;
  readonly scope?: ConfigScope;
  readonly several: SeveralValues;
  /** The repository whose lock timeout counts. */
  readonly settings?: Context;
}): Promise<ReadonlyArray<string | null>> => {
  const parsed = parseConfigKey(key);
  const path = await resolveConfigScopePath(ctx, scope);
  const removal: ValueRemoval = { key, parsed, scope, path, several };
  const change = (text: string) => withoutValues(text, removal);
  return (await changeConfigFile(ctx, path, change, settings)).values;
};

/**
 * Remove a single `key = value` entry from the given scope. Idempotent — if
 * the key is absent nothing is written, though the lock is still taken. If the
 * key appears more than once in the targeted scope, throws
 * `CONFIG_MULTIPLE_VALUES` with `requested: 'remove'` (the caller should use
 * `unsetAllConfigEntries` to clear every occurrence). An emptied section loses
 * its header unless a comment stands near it, see `removeConfigEntry`.
 */
export const unsetConfigEntry = async (input: {
  readonly ctx: Context;
  readonly key: string;
  readonly scope?: ConfigScope;
}): Promise<void> => {
  await removeConfigValues({ ...input, several: 'refuse' });
};

/**
 * Remove every occurrence of `key` from the targeted scope. Idempotent — a
 * missing key writes nothing, though the lock is still taken. Unlike
 * `unsetConfigEntry`, multi-valued keys are explicitly supported: all matching
 * spans are removed in a single edit. An emptied section loses its header
 * unless a comment stands near it, see `removeConfigEntry`.
 */
export const unsetAllConfigEntries = async (input: {
  readonly ctx: Context;
  readonly key: string;
  readonly scope?: ConfigScope;
}): Promise<void> => {
  await removeConfigValues({ ...input, several: 'remove' });
};
