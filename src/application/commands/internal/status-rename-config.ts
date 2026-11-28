import { configBadBooleanValue, configBadNumericValue } from '../../../domain/commands/error.js';
import { parseGitInt } from '../../../domain/config/config-ini.js';
import { parseRenameDetection } from '../../../domain/config/rename-detection.js';
import type { Context } from '../../../ports/context.js';
import { findEntries, type LocatedConfigEntry } from '../../primitives/config-read.js';
import { DEFAULT_PAIRING, type StagedPairing } from './status-rename-pairing.js';

/** git's "unset" sentinel for the rename limit slot: an explicit value equal to it leaves the slot open. */
const RENAME_LIMIT_UNSET = -1;

interface LocatedLimit {
  readonly entry: LocatedConfigEntry;
  readonly value: number;
}

const modeOf = ({ key, source, value }: LocatedConfigEntry): StagedPairing['mode'] => {
  const mode = parseRenameDetection(value);
  if (mode === undefined) throw configBadBooleanValue(key, source, value ?? '');
  return mode;
};

const limitOf = (entry: LocatedConfigEntry): LocatedLimit => {
  const parsed = parseGitInt(entry.value);
  if (!parsed.ok) {
    throw configBadNumericValue(entry.key, entry.source, entry.value ?? '', parsed.reason);
  }
  return { entry, value: parsed.value };
};

const lastOf = <T>(items: ReadonlyArray<T>): T | undefined => items[items.length - 1];

interface SectionedEntry {
  readonly section: 'status' | 'diff';
  readonly entry: LocatedConfigEntry;
}

const tagged = (
  section: SectionedEntry['section'],
  entries: ReadonlyArray<LocatedConfigEntry>,
): ReadonlyArray<SectionedEntry> => entries.map((entry) => ({ section, entry }));

/**
 * git's limit slot holds the last value written: `status.*` always writes, a `diff.*`
 * entry only while the slot is unset, and an explicit -1 writes the unset sentinel.
 */
const settleLimit = (
  slot: LocatedLimit | undefined,
  { section, entry }: SectionedEntry,
): LocatedLimit | undefined => {
  const isOpen = slot === undefined || slot.value === RENAME_LIMIT_UNSET;
  return section === 'diff' && !isOpen ? slot : limitOf(entry);
};

/** A zero limit lifts the cap; a negative one falls back to the default, as git's status does. */
const effectiveLimit = (limit: LocatedLimit | undefined): number | undefined =>
  limit === undefined || limit.value < 0 ? undefined : limit.value;

/** git's `git_status_config` rename slots: the last `status.renames`, else the first `diff.renames`; the limit slot follows its own write order. */
export const readStatusRenameConfig = async (ctx: Context): Promise<StagedPairing> => {
  const [statusRenames, diffRenames, statusLimits, diffLimits] = await Promise.all([
    findEntries(ctx, 'status', 'renames'),
    findEntries(ctx, 'diff', 'renames'),
    findEntries(ctx, 'status', 'renameLimit'),
    findEntries(ctx, 'diff', 'renameLimit'),
  ]);
  const renames = lastOf(statusRenames) ?? diffRenames[0];
  const limit = [...tagged('status', statusLimits), ...tagged('diff', diffLimits)]
    .sort((a, b) => a.entry.line - b.entry.line)
    .reduce(settleLimit, undefined);
  return {
    mode: renames === undefined ? DEFAULT_PAIRING.mode : modeOf(renames),
    limit: effectiveLimit(limit),
  };
};
