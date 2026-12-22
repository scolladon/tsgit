/**
 * Unique object-id abbreviation as git computes it (`odb_find_abbrev_len`):
 * a base length from `core.abbrev` — or, when unset or `auto`, from the
 * approximate object count — then the shortest length from there on at which
 * no other object, loose or packed, in any object source shares the prefix.
 */
import type { ObjectId } from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import { assertValidAbbrevConfig, readConfig } from './config-read.js';
import { assertEverySourceLoadable, getObjectStore, type ObjectSource } from './object-store.js';
import { scanLooseIn, scanPacksIn } from './resolve-oid-prefix.js';

/** git's `FALLBACK_DEFAULT_ABBREV`: the floor of the automatic length. */
const AUTO_ABBREV_FLOOR = 7;
const HEX_DIGIT_BITS = 2;

/** Index of the highest set bit; `0` for `0` and `1`, as git's `msb`. */
const mostSignificantBit = (value: number): number => Math.max(0, Math.floor(Math.log2(value)));

const autoLength = (packedCount: number): number => {
  const bits = mostSignificantBit(packedCount) + 1;
  return Math.max(AUTO_ABBREV_FLOOR, Math.ceil(bits / HEX_DIGIT_BITS));
};

/** A multi-pack-index counts for the packs it covers: git does not open their own indexes. */
const countPackedIn = async ({ registry }: ObjectSource): Promise<number> => {
  const covered = new Set((await registry.midxPacks()).map((pack) => pack.name));
  let total = await registry.midxObjectCount();
  for (const pack of await registry.all()) {
    if (!covered.has(pack.name)) total += (await pack.index()).objectCount;
  }
  return total;
};

/** Packed-object total over every source: git's approximation ignores loose objects. */
const countPackedObjects = async (sources: ReadonlyArray<ObjectSource>): Promise<number> => {
  let total = 0;
  for (const source of sources) total += await countPackedIn(source);
  return total;
};

const baseLength = async (ctx: Context, sources: ReadonlyArray<ObjectSource>): Promise<number> => {
  const configured = (await readConfig(ctx)).core?.abbrev;
  if (configured === 'full') return ctx.hashConfig.hexLength;
  if (typeof configured === 'number') return configured;
  return autoLength(await countPackedObjects(sources));
};

const commonPrefixLength = (left: string, right: string): number => {
  let length = 0;
  while (length < left.length && left[length] === right[length]) length++;
  return length;
};

const rivalsSharing = async (
  ctx: Context,
  sources: ReadonlyArray<ObjectSource>,
  id: ObjectId,
  length: number,
): Promise<ReadonlyArray<ObjectId>> => {
  const prefix = id.slice(0, length);
  const perSource = await Promise.all(
    sources.map((source) =>
      Promise.all([scanLooseIn(ctx, source, prefix), scanPacksIn(source, prefix)]),
    ),
  );
  return [...new Set<ObjectId>(perSource.flat(2))].filter((other) => other !== id);
};

const abbreviateFrom = async (
  ctx: Context,
  sources: ReadonlyArray<ObjectSource>,
  id: ObjectId,
  minLength: number,
): Promise<string> => {
  const fullLength = ctx.hashConfig.hexLength;
  const base = Math.min(minLength, fullLength);
  if (base === fullLength) return id;
  const rivals = await rivalsSharing(ctx, sources, id, base);
  const longestShared = Math.max(base - 1, ...rivals.map((rival) => commonPrefixLength(id, rival)));
  return id.slice(0, Math.min(longestShared + 1, fullLength));
};

/** Checks the config, then reads what every abbreviation of one moment shares. */
const prepareAbbreviation = async (ctx: Context) => {
  await assertValidAbbrevConfig(ctx);
  await assertEverySourceLoadable(ctx);
  const { sources } = await getObjectStore(ctx);
  return { sources, length: await baseLength(ctx, sources) };
};

export const abbreviateObjectId = async (ctx: Context, id: ObjectId): Promise<string> => {
  const { sources, length } = await prepareAbbreviation(ctx);
  return abbreviateFrom(ctx, sources, id, length);
};

/** Abbreviations read at one moment, to be written later without looking again. */
export type KnownAbbreviations = ReadonlyMap<ObjectId, string>;

/** Every id abbreviated against the store as it stands now. */
export const abbreviateAll = async (
  ctx: Context,
  ids: ReadonlyArray<ObjectId>,
): Promise<KnownAbbreviations> => {
  const { sources, length } = await prepareAbbreviation(ctx);
  const known = new Map<ObjectId, string>();
  // One id at a time: a long todo must not open every fan-out directory at once.
  for (const id of new Set(ids)) known.set(id, await abbreviateFrom(ctx, sources, id, length));
  return known;
};

/** The id's abbreviation from `known`, else looked up now. */
export const abbreviationOf = async (
  ctx: Context,
  known: KnownAbbreviations | undefined,
  id: ObjectId,
): Promise<string> => known?.get(id) ?? abbreviateObjectId(ctx, id);

/** `repo_find_unique_abbrev(oid, len)`: an explicit floor, as `describe --abbrev=<n>` asks. */
export const abbreviateObjectIdFrom = async (
  ctx: Context,
  id: ObjectId,
  minLength: number,
): Promise<string> => {
  await assertEverySourceLoadable(ctx);
  const { sources } = await getObjectStore(ctx);
  return abbreviateFrom(ctx, sources, id, minLength);
};
