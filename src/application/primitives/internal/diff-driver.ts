import { resolveAttribute } from '../../../domain/attributes/index.js';
import type { BinaryOverride } from '../../../domain/diff/binary-decision.js';
import { primaryPath } from '../../../domain/diff/change-path.js';
import type { DiffChange } from '../../../domain/diff/diff-change.js';
import { isGitlink } from '../../../domain/diff/mode-kind.js';
import type { DrivenPatchFile, PatchFile } from '../../../domain/diff/patch-serializer.js';
import { userdiffBinaryOverride } from '../../../domain/diff/userdiff-binary.js';
import { isRegularFileMode } from '../../../domain/objects/file-mode.js';
import type { FileMode, FilePath } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../config-read.js';
import { readBigFileThreshold } from './big-file-threshold.js';
import { lazily } from './lazily.js';
import { type AttributeProvider, buildCheckinAttributeProvider } from './read-gitattributes.js';

type ProviderOf = () => Promise<AttributeProvider>;

interface Side {
  readonly path: FilePath;
  readonly mode: FileMode;
  readonly content: Uint8Array;
}

// git looks attributes up for regular files only; any other side gets the default driver.
const attributeOf = async (provider: ProviderOf, side: Side) => {
  if (!isRegularFileMode(side.mode)) return 'unspecified';
  const { sources, macros } = await (await provider()).sourcesForPath(side.path);
  return resolveAttribute(sources, side.path, 'diff', macros);
};

// A gitlink's text is made up, never a blob, so git does not weigh it.
const sizeVerdict = async (ctx: Context, side: Side): Promise<BinaryOverride | undefined> => {
  if (isGitlink(side.mode)) return undefined;
  return side.content.byteLength > (await readBigFileThreshold(ctx)) ? 'binary' : undefined;
};

const sideVerdict = async (
  ctx: Context,
  provider: ProviderOf,
  side: Side | undefined,
): Promise<BinaryOverride | undefined> => {
  if (side === undefined) return undefined;
  const value = await attributeOf(provider, side);
  const drivers = (await readConfig(ctx)).diff;
  return userdiffBinaryOverride(value, drivers) ?? sizeVerdict(ctx, side);
};

const absentVerdict = async (
  ctx: Context,
  change: DiffChange,
): Promise<BinaryOverride | undefined> => {
  const lacksASide = ['add', 'delete', 'type-change'].includes(change.type);
  if (!lacksASide) return undefined;
  return userdiffBinaryOverride('unspecified', (await readConfig(ctx)).diff);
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

const driveFile = async (
  ctx: Context,
  provider: ProviderOf,
  file: PatchFile,
): Promise<DrivenPatchFile> => {
  const [oldKind, newKind, absentKind] = await Promise.all([
    sideVerdict(ctx, provider, oldSideOf(file)),
    sideVerdict(ctx, provider, newSideOf(file)),
    absentVerdict(ctx, file.change),
  ]);
  return {
    ...file,
    ...(oldKind === undefined ? {} : { oldKind }),
    ...(newKind === undefined ? {} : { newKind }),
    ...(absentKind === undefined ? {} : { absentKind }),
  };
};

export interface DiffDriverReader {
  /**
   * Take git's binary-or-text verdict for each side of each file: the `diff` attribute's driver
   * first, then `core.bigFileThreshold`; a side neither settles is left to the NUL sniff.
   */
  readonly drive: (files: ReadonlyArray<PatchFile>) => Promise<ReadonlyArray<DrivenPatchFile>>;
}

/** One reader of the attribute sources, built at the first file that needs it and then shared. */
export const diffDriverReader = (ctx: Context): DiffDriverReader => {
  const provider = lazily(() => buildCheckinAttributeProvider(ctx));
  return { drive: (files) => Promise.all(files.map((file) => driveFile(ctx, provider, file))) };
};
