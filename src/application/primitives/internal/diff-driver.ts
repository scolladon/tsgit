import { type AttributeValue, resolveAttribute } from '../../../domain/attributes/index.js';
import type { BinaryOverride } from '../../../domain/diff/binary-decision.js';
import { BUILTIN_HEADINGS } from '../../../domain/diff/builtin-headings.js';
import { primaryPath } from '../../../domain/diff/change-path.js';
import type { DiffChange } from '../../../domain/diff/diff-change.js';
import type { HeadingRule } from '../../../domain/diff/hunk-heading.js';
import type { DiffAlgorithm } from '../../../domain/diff/line-diff.js';
import { isGitlink } from '../../../domain/diff/mode-kind.js';
import type { DrivenPatchFile, PatchFile } from '../../../domain/diff/patch-serializer.js';
import {
  userdiffBinaryOverride,
  userdiffDriverName,
} from '../../../domain/diff/userdiff-binary.js';
import { isRegularFileMode } from '../../../domain/objects/file-mode.js';
import type { FileMode, FilePath } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { type ParsedConfig, readConfig } from '../config-read.js';
import { readBigFileThreshold } from './big-file-threshold.js';
import { lazily } from './lazily.js';
import { type AttributeProvider, buildCheckinAttributeProvider } from './read-gitattributes.js';

type ProviderOf = () => Promise<AttributeProvider>;

interface Side {
  readonly path: FilePath;
  readonly mode: FileMode;
  readonly content: Uint8Array;
}

const attributeOf = async (provider: ProviderOf, side: Side) => {
  const { sources, macros } = await (await provider()).sourcesForPath(side.path);
  return resolveAttribute(sources, side.path, 'diff', macros);
};

// A gitlink's text is made up, never a blob, so git does not weigh it.
const sizeVerdict = async (ctx: Context, side: Side): Promise<BinaryOverride | undefined> => {
  if (isGitlink(side.mode)) return undefined;
  return side.content.byteLength > (await readBigFileThreshold(ctx)) ? 'binary' : undefined;
};

interface SideReading {
  readonly verdict?: BinaryOverride | undefined;
  readonly heading?: HeadingRule | undefined;
  readonly algorithm?: DiffAlgorithm | undefined;
}

const headingOf = (
  value: AttributeValue,
  drivers: ParsedConfig['diff'],
): HeadingRule | undefined => {
  const name = userdiffDriverName(value, drivers);
  if (name === undefined) return undefined;
  return drivers?.get(name)?.heading ?? BUILTIN_HEADINGS.get(name);
};

// Only a driver the attribute names: git matches a path with no name by no driver's algorithm.
const algorithmOf = (
  value: AttributeValue,
  drivers: ParsedConfig['diff'],
): DiffAlgorithm | undefined =>
  typeof value === 'object' ? drivers?.get(value.set)?.algorithm : undefined;

const readSide = async (
  ctx: Context,
  provider: ProviderOf,
  side: Side | undefined,
): Promise<SideReading> => {
  if (side === undefined) return {};
  const value = await attributeOf(provider, side);
  // git takes the algorithm by the path alone; for the rest, only a regular file has a driver of its own.
  const contentValue = isRegularFileMode(side.mode) ? value : 'unspecified';
  const drivers = (await readConfig(ctx)).diff;
  return {
    verdict: userdiffBinaryOverride(contentValue, drivers) ?? (await sizeVerdict(ctx, side)),
    heading: headingOf(contentValue, drivers),
    algorithm: algorithmOf(value, drivers),
  };
};

/** A side that is not there reads as a path with no attribute: git's `default` driver. */
const readAbsentSide = async (ctx: Context, { type }: DiffChange): Promise<SideReading> => {
  if (type !== 'add' && type !== 'delete' && type !== 'type-change') return {};
  const drivers = (await readConfig(ctx)).diff;
  return {
    verdict: userdiffBinaryOverride('unspecified', drivers),
    heading: headingOf('unspecified', drivers),
  };
};

const oldSideOf = ({ change, oldContent }: PatchFile): Side | undefined => {
  if (!('oldMode' in change) || oldContent === undefined) return undefined;
  const path = 'oldPath' in change ? change.oldPath : primaryPath(change);
  return { path, mode: change.oldMode, content: oldContent };
};

const newSideOf = ({ change, newContent }: PatchFile): Side | undefined => {
  if (!('newMode' in change) || newContent === undefined) return undefined;
  return { path: primaryPath(change), mode: change.newMode, content: newContent };
};

/**
 * git takes a block's patterns from its old side, else from its new one, the missing side of an
 * add or a delete among them. A type change is two blocks, a delete and then an add.
 */
const headingsOf = (
  { type }: DiffChange,
  older: SideReading,
  newer: SideReading,
  absent: SideReading,
): Pick<DrivenPatchFile, 'heading' | 'addedHeading'> => {
  const first = type === 'add' ? absent : older;
  const second = type === 'delete' || type === 'type-change' ? absent : newer;
  const heading = first.heading ?? second.heading;
  const addedHeading = type === 'type-change' ? (absent.heading ?? newer.heading) : undefined;
  return {
    ...(heading === undefined ? {} : { heading }),
    ...(addedHeading === undefined ? {} : { addedHeading }),
  };
};

const verdictsOf = (
  older: SideReading,
  newer: SideReading,
  absent: SideReading,
): Pick<DrivenPatchFile, 'oldKind' | 'newKind' | 'absentKind'> => ({
  ...(older.verdict === undefined ? {} : { oldKind: older.verdict }),
  ...(newer.verdict === undefined ? {} : { newKind: newer.verdict }),
  ...(absent.verdict === undefined ? {} : { absentKind: absent.verdict }),
});

/** The old side's, else the new side's: read from an add or a delete too, for the blocks after it. */
const matchingOf = (older: SideReading, newer: SideReading): Pick<DrivenPatchFile, 'algorithm'> => {
  const algorithm = older.algorithm ?? newer.algorithm;
  return algorithm === undefined ? {} : { algorithm };
};

const driveFile = async (
  ctx: Context,
  provider: ProviderOf,
  file: PatchFile,
): Promise<DrivenPatchFile> => {
  const [older, newer, absent] = await Promise.all([
    readSide(ctx, provider, oldSideOf(file)),
    readSide(ctx, provider, newSideOf(file)),
    readAbsentSide(ctx, file.change),
  ]);
  return {
    ...file,
    ...verdictsOf(older, newer, absent),
    ...headingsOf(file.change, older, newer, absent),
    ...matchingOf(older, newer),
  };
};

export interface DiffDriverReader {
  /**
   * Take git's binary-or-text verdict for each side of each file: the `diff` attribute's driver
   * first, then `core.bigFileThreshold`; a side neither settles is left to the NUL sniff. The
   * driver's heading patterns, not compiled, and its algorithm come with them.
   */
  readonly drive: (files: ReadonlyArray<PatchFile>) => Promise<ReadonlyArray<DrivenPatchFile>>;
}

/** One reader of the attribute sources, built at the first file that needs it and then shared. */
export const diffDriverReader = (ctx: Context): DiffDriverReader => {
  const provider = lazily(() => buildCheckinAttributeProvider(ctx));
  return { drive: (files) => Promise.all(files.map((file) => driveFile(ctx, provider, file))) };
};
