import type { Context } from '../../../ports/context.js';
import { findLastEntries, type LocatedConfigEntry, parseGitBoolean } from '../config-read.js';

const later = (
  found: LocatedConfigEntry | undefined,
  next: LocatedConfigEntry | undefined,
): LocatedConfigEntry | undefined => {
  if (next === undefined) return found;
  return found === undefined || next.line > found.line ? next : found;
};

/**
 * A `[diff]` boolean that may go by several spellings: they name one variable, so the entry
 * latest in the file wins. The config gate refuses a malformed value before any command reads it.
 */
export const readDiffFlag = async (
  ctx: Context,
  spellings: ReadonlyArray<string>,
  fallback: boolean,
): Promise<boolean> => {
  const keys = spellings.map((key) => ['diff', key] as const);
  const entry = (await findLastEntries(ctx, keys)).reduce(later, undefined);
  if (entry === undefined) return fallback;
  const parsed = parseGitBoolean(entry.value);
  return parsed.ok ? parsed.value : fallback;
};
