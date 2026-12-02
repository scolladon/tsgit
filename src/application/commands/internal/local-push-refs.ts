/**
 * The local refs a push matches its sources against: every ref under `refs/`,
 * and each symref — `HEAD` included — onto the ref it finally resolves to.
 */
import type { RefName } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { getRefStore } from '../../primitives/ref-store.js';
import type { LocalPushRefs } from './push-explicit-match.js';
import { readHeadRaw } from './repo-state.js';

const REFS_PREFIX = 'refs/' as RefName;
const HEAD = 'HEAD';
/** git's `SYMREF_MAXDEPTH`: a chain, or a loop, is followed no further. */
const SYMREF_MAX_DEPTH = 5;

const finalTarget = (target: string, targets: ReadonlyMap<string, string>): string => {
  let at = target;
  for (let depth = 1; depth < SYMREF_MAX_DEPTH; depth += 1) {
    const next = targets.get(at);
    if (next === undefined) return at;
    at = next;
  }
  return at;
};

/**
 * git's ref iteration leaves out a symref whose chain ends on no ref: a dangling
 * one, which it warns about, and a loop, which it skips silently.
 */
const endsOnRef = (
  ctx: Context,
  name: string,
  symrefs: ReadonlyMap<string, string>,
  directs: ReadonlySet<string>,
): boolean => {
  const end = symrefs.get(name);
  if (end === undefined || directs.has(end)) return true;
  if (!symrefs.has(end)) ctx.logger?.warn?.(`ignoring dangling symref ${name}`, { refname: name });
  return false;
};

export const readLocalPushRefs = async (ctx: Context): Promise<LocalPushRefs> => {
  const entries = await getRefStore(ctx).listRefs(REFS_PREFIX);
  const targets = new Map<string, string>();
  for (const { name, value } of entries)
    if (value.kind === 'symbolic') targets.set(name, value.target);
  const head = await readHeadRaw(ctx);
  if (head.kind === 'symbolic') targets.set(HEAD, head.target);
  const symrefs = new Map<string, string>();
  for (const [name, target] of targets) symrefs.set(name, finalTarget(target, targets));
  const directs = new Set(entries.filter((e) => e.value.kind !== 'symbolic').map((e) => e.name));
  const names = entries.map((entry) => entry.name);
  return { names: names.filter((name) => endsOnRef(ctx, name, symrefs, directs)), symrefs };
};
