import type { RenameDetection } from '../../../domain/config/rename-detection.js';
import type { DiffChange, TreeDiff } from '../../../domain/diff/diff-change.js';
import type { SimilarityScore } from '../../../domain/diff/similarity.js';
import type { IndexEntry } from '../../../domain/git-index/index-entry.js';
import { FILE_MODE, type FileMode } from '../../../domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import {
  convertedWorktreeBytes,
  type WorkingTreeDelta,
} from '../../primitives/compare-working-tree-entry.js';
import { detectSimilarityRenames } from '../../primitives/detect-similarity-renames.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { buildCheckinAttributeProvider } from '../../primitives/internal/read-gitattributes.js';
import { serializeAndHash } from '../../primitives/internal/serialize-and-hash.js';

export interface StagedPairing {
  readonly mode: RenameDetection;
  readonly limit: number | undefined;
}

export const DEFAULT_PAIRING: StagedPairing = { mode: 'renames', limit: undefined };

/** What a dirty check pairs with: nothing, since pairing never changes whether a tree is clean. */
export const NO_PAIRING: StagedPairing = { mode: 'off', limit: undefined };

const PERCENT = 100;

/** git's `similarity_index`: the score as a whole percentage, rounded down. */
export const similarityPercent = ({ score, maxScore }: SimilarityScore): number =>
  Math.floor((score * PERCENT) / maxScore);

const hasPairingShape = (changes: ReadonlyArray<DiffChange>, mode: RenameDetection): boolean => {
  let adds = false;
  let deletes = false;
  let modifies = false;
  for (const change of changes) {
    adds ||= change.type === 'add';
    deletes ||= change.type === 'delete';
    modifies ||= change.type === 'modify';
  }
  if (mode === 'copies') return adds && (deletes || modifies);
  return adds && deletes;
};

/** git's status rename pass over the staged column; a diff with nothing to pair is returned as is, with no detector call. */
export const pairStagedRenames = (
  ctx: Context,
  staged: TreeDiff,
  { mode, limit }: StagedPairing,
): Promise<TreeDiff> => {
  if (mode === 'off' || !hasPairingShape(staged.changes, mode)) return Promise.resolve(staged);
  return detectSimilarityRenames(ctx, staged, detectOptionsOf({ mode, limit }));
};

const detectOptionsOf = ({ mode, limit }: StagedPairing) => ({
  copies: mode === 'copies' ? ('on' as const) : ('off' as const),
  ...(limit !== undefined && { limit }),
});

/** What git's work-tree rename pass reads: the stage-0 entries and each tracked file's delta. */
export interface WorktreePairingInput {
  readonly workDir: string;
  readonly stage0Map: ReadonlyMap<FilePath, IndexEntry>;
  readonly workingMap: ReadonlyMap<FilePath, WorkingTreeDelta>;
}

/** One work-tree rename or copy: the destination path, its source's index blob, and where it came from. */
export interface WorktreePair {
  readonly path: FilePath;
  readonly kind: 'renamed' | 'copied';
  readonly origin: { readonly path: FilePath; readonly score: number };
  readonly source: { readonly id: ObjectId; readonly mode: FileMode };
}

interface WorktreeCandidates {
  readonly deleted: ReadonlyArray<DiffChange>;
  readonly present: ReadonlyArray<readonly [FilePath, IndexEntry, FileMode]>;
}

const isPlaceholder = (entry: IndexEntry): boolean => entry.flags.intentToAdd;

const deleteOfEntry = (path: FilePath, entry: IndexEntry): DiffChange => ({
  type: 'delete',
  oldPath: path,
  oldId: entry.id,
  oldMode: entry.mode,
});

const candidatesOf = ({ stage0Map, workingMap }: WorktreePairingInput): WorktreeCandidates => {
  const deleted: DiffChange[] = [];
  const present: Array<readonly [FilePath, IndexEntry, FileMode]> = [];
  for (const [path, entry] of stage0Map) {
    const delta = workingMap.get(path);
    if (delta === undefined) continue;
    if (!isPlaceholder(entry) && delta.status === 'absent')
      deleted.push(deleteOfEntry(path, entry));
    const mode = delta.worktreeMode;
    const holdsContent = mode !== undefined && mode !== FILE_MODE.GITLINK;
    if (isPlaceholder(entry) && delta.status !== 'absent' && holdsContent) {
      present.push([path, entry, mode]);
    }
  }
  return { deleted, present };
};

const LINK_ENCODER = new TextEncoder();

/** The bytes git hashes for a present work-tree file: a symlink's target verbatim, a file cleaned. */
const worktreeBytes = async (
  ctx: Context,
  workDir: string,
  provider: Awaited<ReturnType<typeof buildCheckinAttributeProvider>>,
  [path, entry, mode]: readonly [FilePath, IndexEntry, FileMode],
): Promise<Uint8Array> => {
  const abs = joinPath(workDir, path);
  if (mode === FILE_MODE.SYMLINK) return LINK_ENCODER.encode(await ctx.fs.readlink(abs));
  return convertedWorktreeBytes(ctx, provider, entry, await ctx.fs.read(abs), undefined);
};

const pairOf = (change: DiffChange): WorktreePair | undefined => {
  if (change.type !== 'rename' && change.type !== 'copy') return undefined;
  return {
    path: change.newPath,
    kind: change.type === 'rename' ? 'renamed' : 'copied',
    origin: { path: change.oldPath, score: similarityPercent(change.similarity) },
    source: { id: change.oldId, mode: change.oldMode },
  };
};

/** git's work-tree rename pass: deleted tracked paths (`absent`) against intent-to-add entries, the work-tree content hashed for those entries only. */
export const pairWorktreeRenames = async (
  ctx: Context,
  input: WorktreePairingInput,
  pairing: StagedPairing,
): Promise<ReadonlyArray<WorktreePair>> => {
  if (pairing.mode === 'off') return [];
  const { deleted, present } = candidatesOf(input);
  if (deleted.length === 0 || present.length === 0) return [];
  const provider = await buildCheckinAttributeProvider(ctx);
  const added: DiffChange[] = [];
  const unstored = new Map<ObjectId, Uint8Array>();
  for (const candidate of present) {
    const content = await worktreeBytes(ctx, input.workDir, provider, candidate);
    const { id } = await serializeAndHash(ctx, { type: 'blob', id: '' as ObjectId, content });
    unstored.set(id, content);
    added.push({ type: 'add', newPath: candidate[0], newId: id, newMode: candidate[2] });
  }
  const detected = await detectSimilarityRenames(
    ctx,
    { changes: [...deleted, ...added] },
    detectOptionsOf(pairing),
    undefined,
    unstored,
  );
  return detected.changes.flatMap((change) => pairOf(change) ?? []);
};
