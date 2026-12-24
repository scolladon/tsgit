import { resolveAttribute } from '../../domain/attributes/index.js';
import type { BinaryOverride } from '../../domain/diff/binary-decision.js';
import { primaryPath } from '../../domain/diff/change-path.js';
import type { FlatTree, FlatTreeEntry } from '../../domain/diff/flat-tree.js';
import {
  type AddChange,
  computeStatFields,
  type DeleteChange,
  type DiffChange,
  diffTrees as domainDiffTrees,
  type LineKey,
  lineKeyIsActive,
  MAX_FLAT_TREE_ENTRIES,
  type ModifyChange,
  resolveLineKey,
  type StatDiffChange,
  type StatFieldsOptions,
  type StatTreeDiff,
  type TreeDiff,
} from '../../domain/diff/index.js';
import { scanEqual } from '../../domain/diff/line-digest-scanner.js';
import { isGitlink } from '../../domain/diff/mode-kind.js';
import { diffRawTrees } from '../../domain/diff/raw-tree-diff.js';
import type { RenameDetectOptions } from '../../domain/diff/rename-detect.js';
import { computeRewriteStatFields } from '../../domain/diff/stat-fields.js';
import { userdiffBinaryOverride } from '../../domain/diff/userdiff-binary.js';
import { decodeEscapingInvalid } from '../../domain/objects/encoding.js';
import {
  treeCycleDetected,
  treeDepthExceeded,
  treeEntryLimitExceeded,
  unexpectedObjectType,
} from '../../domain/objects/error.js';
import { isDirectory } from '../../domain/objects/file-mode.js';
import {
  type FilePath,
  type ObjectId,
  parseCommitContent,
  parseTagContent,
  type Tree,
} from '../../domain/objects/index.js';
import {
  type CursorName,
  cursorEscapedName,
  cursorName,
} from '../../domain/objects/tree-cursor.js';
import type { Context } from '../../ports/context.js';
import { readConfig } from './config-read.js';
import { detectBreakRewrites, detectSimilarityRenames } from './detect-similarity-renames.js';
import { boundedMapFor, limiterFor } from './internal/concurrency.js';
import type { ConcurrencyLimiter } from './internal/concurrency-limiter.js';
import { patchWeighsBlob, statWeighsBlob } from './internal/diff-binary-weighing.js';
import {
  type FlattenBounds,
  flattenRawTree,
  resolveFlattenBounds,
} from './internal/flatten-raw.js';
import { peelChain } from './internal/peel-chain.js';
import { joinPath, readRawTreeById as readRawTree } from './internal/raw-tree-io.js';
import { type AttributeProvider, buildAttributeProvider } from './internal/read-gitattributes.js';
import { assertBigFileThresholdValid } from './internal/repo-settings-gate.js';
import { resolveMaxTreeDepth } from './internal/resolve-max-tree-depth.js';
import { walkRawSubtree } from './internal/walk-raw-subtree.js';
import { isWhitespaceOnlyModify } from './internal/whitespace-drop-predicate.js';
import { materialisePatchFiles } from './materialise-patch-files.js';
import { readRawObject } from './read-object.js';
import { readTree } from './read-tree.js';
import type { DiffTreesInput, DiffTreesOptions } from './types.js';
import { exceedsMaxTreeDepth, exceedsMaxTreeEntries } from './validators.js';

const EMPTY = new Uint8Array(0);

/** `true` for a modify `-B` kept broken (dissimilar enough, never re-merged) —
 *  git's `complete_rewrite` path: numstat counts the whole file on each side
 *  and the whitespace drop pass never drops it, regardless of line-key mode. */
function isKeptBroken(change: DiffChange): boolean {
  return change.type === 'modify' && change.broken !== undefined;
}

/**
 * Diff two tree-like targets, returning the structured `TreeDiff`. Pass
 * `recursive: true` to expand nested directories into per-file leaf changes
 * instead of directory-mode entries, and `withStat: true` to attach per-file
 * line counts (a `StatTreeDiff`).
 *
 * A recursive descent is bounded by `core.maxTreeDepth`, read from the
 * repository-local config (default 2048 when unset) and honoured unclamped —
 * a tree nested deeper than the configured cap throws `TREE_DEPTH_EXCEEDED`.
 */
export function diffTrees(
  ctx: Context,
  a: DiffTreesInput,
  b: DiffTreesInput,
  options: DiffTreesOptions & { withStat: true },
): Promise<StatTreeDiff>;
export function diffTrees(
  ctx: Context,
  a: DiffTreesInput,
  b: DiffTreesInput,
  options?: DiffTreesOptions,
): Promise<TreeDiff>;
export async function diffTrees(
  ctx: Context,
  a: DiffTreesInput,
  b: DiffTreesInput,
  options?: DiffTreesOptions,
): Promise<TreeDiff | StatTreeDiff> {
  const effective = withRecursiveForStat(options);
  const rawDiff = await resolveAndDiff(ctx, a, b, effective);
  const diff = await detectChanges(ctx, rawDiff, a, effective);

  const lineKey = resolveLineKey(effective ?? {});
  const lineKeyActive = lineKeyIsActive(lineKey);
  const ignoreBlankLines = effective?.ignoreBlankLines === true;
  const withStat = effective?.withStat === true;

  if (lineKeyActive || withStat) {
    return applyLinePassAndStat(ctx, diff, lineKey, lineKeyActive, ignoreBlankLines, withStat);
  }
  return diff;
}

/**
 * git recurses before rename/copy detection for any content-reading output
 * format (`--numstat`, `--stat`, `-p`) — a tree pair has no lines to diff, so
 * pairing must run on leaves. `withStat` is that format: force `recursive`
 * regardless of what the caller passed, so detection never sees a
 * directory-mode entry.
 */
function withRecursiveForStat(options: DiffTreesOptions | undefined): DiffTreesOptions | undefined {
  if (options?.withStat !== true) return options;
  return { ...options, recursive: true };
}

/**
 * Route to the configured change-detection pass over the raw diff: full
 * rename/copy detection when `detectRenames` is on; `-B` break detection
 * alone when it is off but `renameOptions.breakRewrites` is set (git's
 * `--no-renames -B` — no rename or copy pairing ever runs); the raw diff
 * untouched otherwise.
 */
async function detectChanges(
  ctx: Context,
  rawDiff: TreeDiff,
  a: DiffTreesInput,
  options: DiffTreesOptions | undefined,
): Promise<TreeDiff> {
  if (options?.detectRenames === true) {
    return detectSimilarityRenames(
      ctx,
      rawDiff,
      options.renameOptions,
      await buildPreimage(
        ctx,
        a,
        options.renameOptions,
        options.recursive === true ? 'recursive' : 'top-level',
      ),
    );
  }
  const breakRewrites = options?.renameOptions?.breakRewrites;
  if (breakRewrites === undefined || breakRewrites === false) return rawDiff;
  return detectBreakRewrites(ctx, rawDiff, breakRewrites);
}

/**
 * Resolve both inputs and compute the top-level diff. The recursive branch
 * resolves to raw bytes and walks the byte-cursor merge-join; the
 * non-recursive branch keeps resolving to parsed `Tree` objects — the two
 * branches never both resolve the same input, so only one read path runs.
 */
async function resolveAndDiff(
  ctx: Context,
  a: DiffTreesInput,
  b: DiffTreesInput,
  options: DiffTreesOptions | undefined,
): Promise<TreeDiff> {
  if (options?.recursive === true) {
    const [aContent, bContent] = await Promise.all([
      resolveRawInput(ctx, a),
      resolveRawInput(ctx, b),
    ]);
    return diffRecursive(ctx, aContent, bContent);
  }
  const [treeA, treeB] = await Promise.all([resolveInput(ctx, a), resolveInput(ctx, b)]);
  return domainDiffTrees(treeA, treeB);
}

/**
 * The recursive diff with escaped paths: two names that differ only in bytes
 * that are not UTF-8 stay two paths, where `diffTrees` reads both as U+FFFD.
 */
export async function diffTreesEscaped(
  ctx: Context,
  a: ObjectId | undefined,
  b: ObjectId | undefined,
): Promise<TreeDiff> {
  const [oldContent, newContent] = await Promise.all([
    resolveRawInput(ctx, a),
    resolveRawInput(ctx, b),
  ]);
  return diffRecursive(ctx, oldContent, newContent, MAX_FLAT_TREE_ENTRIES, cursorEscapedName);
}

/**
 * The top-level diff with escaped paths, a sub-tree left as one entry. The domain diff
 * still sorts and pairs by the raw name bytes.
 */
export async function diffTopLevelEscaped(
  ctx: Context,
  a: DiffTreesInput,
  b: DiffTreesInput,
): Promise<TreeDiff> {
  const [treeA, treeB] = await Promise.all([resolveInput(ctx, a), resolveInput(ctx, b)]);
  return domainDiffTrees(withEscapedNames(treeA), withEscapedNames(treeB));
}

const withEscapedNames = (tree: Tree | undefined): Tree | undefined =>
  tree && {
    ...tree,
    entries: tree.entries.map((entry) => ({
      ...entry,
      name: decodeEscapingInvalid(entry.nameBytes),
    })),
  };

/** Resolve the stat options for one file: line-key + blank when a mode is active,
 *  blank-only when only `ignoreBlankLines` is set, else none (plain counts).
 *  When `numstatBinaryOverride` is set it is threaded through unchanged. */
function statOptionsFor(
  lineKey: LineKey,
  lineKeyActive: boolean,
  ignoreBlankLines: boolean,
  numstatBinaryOverride: BinaryOverride | undefined,
): StatFieldsOptions | undefined {
  const override = numstatBinaryOverride !== undefined ? { numstatBinaryOverride } : {};
  // equivalent-mutant: `if (lineKeyActive)` -> `if (true)` — when lineKeyActive is false the key is mode 'none' + no ignoreCrAtEol, so normalizeLine is the identity and computeStatFields treats { lineKey: <none> } identically to omitting lineKey; counts are unchanged.
  if (lineKeyActive) return { lineKey, ignoreBlankLines, ...override };
  // equivalent-mutant: `if (ignoreBlankLines)` -> `if (true)` — reached only when lineKeyActive is false; with ignoreBlankLines false, { ignoreBlankLines: false } and undefined both yield lineKey undefined + blankKey undefined in computeStatFields, so counts are identical.
  if (ignoreBlankLines) return { ignoreBlankLines, ...override };
  if (numstatBinaryOverride !== undefined) return { numstatBinaryOverride };
  return undefined;
}

/** A change with a blob side git weighs for binary-ness — a gitlink has none. */
const weighsContent = (change: DiffChange): boolean => {
  if (change.type === 'add') return !isGitlink(change.newMode);
  if (change.type === 'delete') return !isGitlink(change.oldMode);
  return !isGitlink(change.oldMode) || !isGitlink(change.newMode);
};

type BlobWeighing = (ctx: Context, provider: AttributeProvider, path: FilePath) => Promise<boolean>;

const anyBlobWeighed = async (
  ctx: Context,
  changes: ReadonlyArray<DiffChange>,
  getProvider: () => Promise<AttributeProvider>,
  weighsBlob: BlobWeighing,
): Promise<boolean> => {
  for (const change of changes) {
    if (
      weighsContent(change) &&
      (await weighsBlob(ctx, await getProvider(), primaryPath(change)))
    ) {
      return true;
    }
  }
  return false;
};

/**
 * git's `diff_filespec_is_binary` reads `core.bigFileThreshold` for a blob
 * side whose attributes leave binary-ness open.
 */
const readThresholdWhenWeighing = async (
  ctx: Context,
  changes: ReadonlyArray<DiffChange>,
  getProvider: () => Promise<AttributeProvider>,
  weighsBlob: BlobWeighing,
): Promise<void> => {
  if (await anyBlobWeighed(ctx, changes, getProvider, weighsBlob)) {
    await assertBigFileThresholdValid(ctx);
  }
};

/** One provider per pass, built on first need. */
const lazyProvider = (ctx: Context): (() => Promise<AttributeProvider>) => {
  let providerPromise: Promise<AttributeProvider> | undefined;
  return () => {
    providerPromise ??= buildAttributeProvider(ctx);
    return providerPromise;
  };
};

/**
 * Route the drop-pass predicate and the stat pass to the cheapest mechanism
 * for what the caller asked for. `lineKeyActive && !withStat` (the common
 * `git diff -w`-style predicate-only call) never needs blob content beyond
 * the drop verdict, so it streams both blobs directly — skipping
 * `materialisePatchFiles` (full read + textconv + attribute resolution)
 * entirely. Any other combination needs materialised content (for counts
 * and/or textconv-aware bytes) and keeps the full stat pass.
 */
async function applyLinePassAndStat(
  ctx: Context,
  diff: TreeDiff,
  lineKey: LineKey,
  lineKeyActive: boolean,
  ignoreBlankLines: boolean,
  withStat: boolean,
): Promise<TreeDiff | StatTreeDiff> {
  if (lineKeyActive && !withStat) {
    return applyDropPredicate(ctx, diff, lineKey, ignoreBlankLines);
  }
  return applyStatPass(ctx, diff, lineKey, lineKeyActive, ignoreBlankLines, withStat);
}

/**
 * Materialise blobs once, run the drop pass and stat in a single traversal.
 * When `lineKeyActive`, drops modify changes whose drop verdict comes from
 * `dropVerdict` — the same synchronous scanner and ladder the predicate-only
 * path drives, not the stat counts computed alongside it. When `withStat`,
 * attaches per-file counts to every surviving change: a kept-broken modify
 * (`isKeptBroken`) gets `computeRewriteStatFields` — the whole file counted
 * on each side, git's `complete_rewrite` numstat — every other change keeps
 * `computeStatFields`'s line diff. Consistency between the two drop paths
 * holds by construction: both run the same scanner, rather than two
 * independently maintained verdicts.
 *
 * The verdict runs BEFORE the counts, and both are pure functions of the same
 * two buffers: a dropped file's counts would be discarded, so computing them
 * would be a whole `diffLines` interning pass plus Myers trace thrown away —
 * on a whitespace-only commit, for every file in it.
 */
async function applyStatPass(
  ctx: Context,
  diff: TreeDiff,
  lineKey: LineKey,
  lineKeyActive: boolean,
  ignoreBlankLines: boolean,
  withStat: boolean,
): Promise<TreeDiff | StatTreeDiff> {
  const getProvider = lazyProvider(ctx);
  const files = await materialisePatchFiles(ctx, diff.changes, {
    applyTextconv: true,
    runTextconv: false,
    getProvider,
  });
  await readThresholdWhenWeighing(ctx, diff.changes, getProvider, statWeighsBlob);
  const surviving: Array<DiffChange | StatDiffChange> = [];
  for (const file of files) {
    // git's builtin_diffstat never calls fill_textconv — numstat/stat (and the
    // whitespace-drop verdict that gates a row's presence) count the RAW blob,
    // never the textconv OUTPUT the patch hunk (a separate call) renders.
    const oldContent = file.numstatOldContent ?? file.oldContent ?? EMPTY;
    const newContent = file.numstatNewContent ?? file.newContent ?? EMPTY;
    const dropped =
      lineKeyActive &&
      dropVerdict(
        file.change,
        oldContent,
        newContent,
        lineKey,
        ignoreBlankLines,
        file.numstatBinaryOverride,
      );
    if (dropped) continue;
    const stats = isKeptBroken(file.change)
      ? computeRewriteStatFields(oldContent, newContent, file.numstatBinaryOverride)
      : computeStatFields(
          oldContent,
          newContent,
          statOptionsFor(lineKey, lineKeyActive, ignoreBlankLines, file.numstatBinaryOverride),
        );
    surviving.push(withStat ? { ...file.change, ...stats } : file.change);
  }
  return { changes: surviving };
}

/**
 * Predicate-only drop pass (no `withStat`): stream each `modify` change's
 * blobs to decide keep/drop without materialising content. Non-modify
 * changes are never dropped and need no I/O at all.
 */
async function applyDropPredicate(
  ctx: Context,
  diff: TreeDiff,
  lineKey: LineKey,
  ignoreBlankLines: boolean,
): Promise<TreeDiff> {
  // One lazily-built provider per drop pass: the streaming predicate is
  // blind to `.gitattributes`, so attribute-affected paths must be detected
  // up front and routed through the materialise-based verdict instead.
  const getProvider = lazyProvider(ctx);
  await readThresholdWhenWeighing(ctx, diff.changes, getProvider, patchWeighsBlob);
  const drops = await boundedMapFor(ctx, 'ioBound', diff.changes, (change) =>
    changeShouldDrop(ctx, change, lineKey, ignoreBlankLines, getProvider),
  );
  return { changes: diff.changes.filter((_, index) => !drops[index]) };
}

/** `true` when more than the blobs' own bytes decides the path: a `diff`
 *  attribute, or `diff.default.binary` for a path without one. */
async function isDiffSteered(
  ctx: Context,
  change: DiffChange,
  getProvider: () => Promise<AttributeProvider>,
): Promise<boolean> {
  const provider = await getProvider();
  const filePath = primaryPath(change);
  const { sources, macros } = await provider.sourcesForPath(filePath);
  if (resolveAttribute(sources, filePath, 'diff', macros) !== 'unspecified') return true;
  return userdiffBinaryOverride('unspecified', (await readConfig(ctx)).diff) !== undefined;
}

/**
 * The stat-path verdict for one modify change — materialised content,
 * textconv applied, binary override honoured — used whenever an attribute
 * steers the file, so the predicate path can never diverge from
 * `applyStatPass` (or from git) on attribute-marked files.
 */
async function materialisedShouldDrop(
  ctx: Context,
  change: DiffChange,
  lineKey: LineKey,
  ignoreBlankLines: boolean,
  getProvider: () => Promise<AttributeProvider>,
): Promise<boolean> {
  const files = await materialisePatchFiles(ctx, [change], { applyTextconv: true, getProvider });
  // boundedMapFor (materialisePatchFiles' worker) returns exactly one result per input
  // change or rejects — never fewer — so a 1-element input always yields files[0].
  const file = files[0]!;
  return dropVerdict(
    file.change,
    file.oldContent ?? EMPTY,
    file.newContent ?? EMPTY,
    lineKey,
    ignoreBlankLines,
    file.numstatBinaryOverride,
  );
}

/**
 * A non-recursive diff can legitimately carry a directory-mode add/delete/
 * modify (a whole changed/added/removed sub-directory, paired as tree oids).
 * Git cannot line-diff a tree, so under any whitespace-ignore mode every
 * such entry is dropped outright — matching `git diff-tree -w` (no `-r`),
 * which never shows a directory-mode entry regardless of add/delete/modify.
 */
function isDirectoryModeChange(change: DiffChange): boolean {
  if (change.type === 'add') return isDirectory(change.newMode);
  if (change.type === 'delete') return isDirectory(change.oldMode);
  // type-change is the one case excluded here: classifySamePath only emits it when
  // !isSameKind(oldMode, newMode), so exactly 0 or 1 side is ever a directory, never
  // both, and it falls through to `return false` below rather than joining this branch.
  if (change.type === 'modify' || change.type === 'rename' || change.type === 'copy')
    // Stryker disable next-line LogicalOperator: equivalent — modify only reaches here
    // when isSameKind(oldMode, newMode) (classifySamePath's own guard). A rename/copy
    // pairs sources and destinations by exactKey, which uses the RAW mode for any
    // non-file kind — and a tree has exactly one raw mode (040000) — so a directory
    // side only ever pairs with another directory side (a non-recursive diff's exact
    // tree-oid rename/copy, e.g. `R100 olddir newdir`). Either way isDirectory(oldMode)
    // === isDirectory(newMode) always holds, so X&&X === X||X for any X.
    return isDirectory(change.oldMode) && isDirectory(change.newMode);
  return false;
}

async function changeShouldDrop(
  ctx: Context,
  change: DiffChange,
  lineKey: LineKey,
  ignoreBlankLines: boolean,
  getProvider: () => Promise<AttributeProvider>,
): Promise<boolean> {
  if (isDirectoryModeChange(change)) return true;
  if (change.type !== 'modify') return false;
  if (isKeptBroken(change)) return false;
  if (await isDiffSteered(ctx, change, getProvider)) {
    return materialisedShouldDrop(ctx, change, lineKey, ignoreBlankLines, getProvider);
  }
  return isWhitespaceOnlyModify(ctx, change, lineKey, ignoreBlankLines);
}

/**
 * The stat path's drop verdict — routed through the same synchronous scanner
 * and ladder the predicate-only path drives (`scanEqual`,
 * `line-digest-scanner.ts`), so the two paths cannot answer differently for
 * the same pair of blobs. Only `modify` changes are ever dropped, and a
 * kept-broken one never is — git's `complete_rewrite` skips xdiff (and so
 * the whitespace drop) entirely. The `.gitattributes` binary override is
 * threaded into the scanner rather than short-circuited here, so all three
 * of its states are honoured by one decision: a forced-binary side is never
 * dropped, a forced-text side drops a whitespace-only change even over NUL
 * bytes (matching git), and an unattributed path keeps git's NUL-window
 * content sniff.
 */
function dropVerdict(
  change: DiffChange,
  oldContent: Uint8Array,
  newContent: Uint8Array,
  lineKey: LineKey,
  ignoreBlankLines: boolean,
  numstatBinaryOverride: BinaryOverride | undefined,
): boolean {
  if (change.type !== 'modify') return false;
  if (isKeptBroken(change)) return false;
  return scanEqual(oldContent, newContent, lineKey, ignoreBlankLines, numstatBinaryOverride);
}

/** `tree`'s own entries, one level, no recursion — a subdirectory becomes a
 *  copy source keyed by its own tree oid rather than descended into,
 *  matching which paths a non-recursive diff's own raw pass ever offers. */
function topLevelEntries(tree: Tree): FlatTree['entries'] {
  const entries = new Map<FilePath, FlatTreeEntry>();
  for (const entry of tree.entries) {
    entries.set(entry.name as FilePath, { id: entry.id, mode: entry.mode });
  }
  return entries;
}

/**
 * Build the flat preimage map for copies:'harder'. Recursive: every LEAF
 * path in tree A becomes a copy source (`flattenRawTree`). Non-recursive:
 * only tree A's OWN top-level entries do — files and subdirectories alike —
 * since that is the finest grain a non-recursive diff's own raw pass ever
 * pairs a same-oid destination against (git never looks inside an unchanged
 * subdirectory there either).
 * Returns undefined when copies:'harder' is not active or `a` is absent. An `ObjectId`
 * is peeled to its tree first (a commit or tag oid must resolve exactly like the
 * tree-oid form does) — `flattenRawTree` refuses anything but a tree, so `a` cannot be
 * handed to it unresolved. `peelToTree` already reads the terminal tree's raw bytes as
 * its last peel hop, so they are threaded straight into `flattenRawTree` as `preread`
 * rather than re-read — one read total, not two. A caller-supplied `Tree` has no
 * preread bytes available and is passed through unchanged.
 */
async function buildPreimage(
  ctx: Context,
  a: DiffTreesInput,
  renameOptions: RenameDetectOptions | undefined,
  traversal: 'recursive' | 'top-level',
): Promise<FlatTree['entries'] | undefined> {
  if (renameOptions?.copies !== 'harder' || a === undefined) return undefined;
  if (traversal === 'top-level') {
    const tree = await resolveInput(ctx, a);
    return tree === undefined ? undefined : topLevelEntries(tree);
  }
  const bounds = await resolveFlattenBounds(ctx);
  if (typeof a !== 'string') {
    return (await flattenRawTree(ctx, a, bounds)).entries;
  }
  const peeled = await peelToTree(ctx, a);
  return (await flattenRawTree(ctx, peeled.id, bounds, peeled.content)).entries;
}

async function resolveInput(ctx: Context, input: DiffTreesInput): Promise<Tree | undefined> {
  // Stryker disable next-line ConditionalExpression: equivalent — undefined input is not a string, so skipping this guard falls through to `return input`, which is also undefined; identical outcome.
  if (input === undefined) return undefined;
  if (typeof input === 'string') {
    return readTree(ctx, input);
  }
  return input;
}

/**
 * Raw sibling of `resolveInput`, used only by the recursive branch. A caller-supplied
 * `Tree` is re-read raw by its own `id` — one walk implementation at every level, at
 * the cost of a hand-forged `Tree` whose `id` is not in the store now throwing
 * `OBJECT_NOT_FOUND`. An `ObjectId` is peeled via `peelToTree` — commit -> tree and
 * tag -> tree, same max-peel-depth bound as `readTree` — so a commit/tag oid keeps
 * working, with every hop read raw exactly once (no redundant parse of the tree).
 */
async function resolveRawInput(
  ctx: Context,
  input: DiffTreesInput,
): Promise<Uint8Array | undefined> {
  if (input === undefined) return undefined;
  if (typeof input !== 'string') return readRawTree(ctx, input.id);
  return (await peelToTree(ctx, input)).content;
}

interface PeeledTree {
  readonly id: ObjectId;
  readonly content: Uint8Array;
}

/**
 * Peel a commit or tag oid down to the tree it ultimately points at. Shares
 * `readTree`'s peel loop (`peelChain`, same revisit guard, same
 * non-tree refusal) but reads every hop once as raw bytes, parsing only the
 * commit/tag body needed to find the next hop's id — the terminal tree is
 * never parsed, only read, so a peel never pays for a `Tree` parse it
 * immediately discards.
 */
async function peelToTree(ctx: Context, id: ObjectId): Promise<PeeledTree> {
  const { id: currentId, result } = await peelChain(ctx, id, readRawObject, (raw, hopId) => {
    if (raw.type === 'commit') return parseCommitContent(hopId, raw.content).data.tree;
    if (raw.type === 'tag') return parseTagContent(hopId, raw.content).data.object;
    return undefined;
  });
  if (result.type !== 'tree') throw unexpectedObjectType('tree', result.type, currentId);
  return { id: currentId, content: result.content };
}

/**
 * The root-to-current path for one side, as an immutable cons list: each level
 * allocates ONE node pointing at its parent, so every sibling shares its
 * ancestors' nodes instead of copying them.
 *
 * Deliberately not a per-level array copy and deliberately not a shared
 * mutable `Set`. An array copy costs O(depth) fresh pointers per level, so a
 * descent holds O(depth^2) of them live — which at a large configured
 * `core.maxTreeDepth` is heap exhaustion, an uncatchable abort rather than the
 * typed refusal the depth cap exists to produce. A mutable `Set` would fix the
 * memory but not survive this walk: `diffRecursiveLevel` fans changed subtrees
 * out through `boundedMapFor`, so several sibling descents share one cursor at
 * the same instant and would observe each other's ancestry. Immutable sharing
 * is what satisfies both constraints at once — O(depth) total memory, and
 * every concurrent sibling still sees exactly its own path.
 */
interface AncestryNode {
  readonly id: ObjectId;
  readonly parent: AncestryNode | undefined;
}

/** Walk the chain looking for `id`. O(depth), the same comparison count the
 *  array's `includes()` cost — only the memory changed. */
const ancestryHas = (node: AncestryNode | undefined, id: ObjectId): boolean => {
  for (let cur = node; cur !== undefined; cur = cur.parent) {
    if (cur.id === id) return true;
  }
  return false;
};

/** Recursion state threaded through `diffRecursiveLevel` — tracks the full-path
 * prefix plus per-side cycle/depth guards, mirroring `walkTree`'s protection
 * (the merge-join below descends into changed subtrees directly, bypassing
 * `walkTree`, so it must re-establish the same safety net). */
interface DiffCursor {
  readonly prefix: string;
  readonly depth: number;
  readonly oldStack: AncestryNode | undefined;
  readonly newStack: AncestryNode | undefined;
}

const ROOT_CURSOR: DiffCursor = { prefix: '', depth: 0, oldStack: undefined, newStack: undefined };

interface DiffWalkCounter {
  value: number;
}

/** Shared, mutable entry-count budget for one `diffRecursive` call — threaded
 *  through every level of the merge-join and every `diffChangedSubtree`
 *  descent so a diamond DAG (the same subtree pair reached via more than one
 *  path) is bounded by its TOTAL entries visited, not just per level. Without
 *  memoisation across paths, each revisit re-walks the shared subtree, so the
 *  cap is what stops that from growing unbounded.
 *
 *  `limiter` is ONE `ConcurrencyLimiter` for the WHOLE operation, created
 *  once and threaded into every `walkRawSubtree` call `expandAddedSubtree`/
 *  `expandDeletedSubtree` make — sibling subtree expansions (added and
 *  deleted directories, expanded concurrently by the `boundedMapFor` calls
 *  below) queue behind the SAME budget instead of each call minting its own
 *  and multiplying the effective in-flight object-read count. */
interface DiffWalkState {
  readonly counter: DiffWalkCounter;
  readonly maxEntries: number;
  /** Resolved once per `diffRecursive` call (never per level) from
   *  `core.maxTreeDepth` — see `diffChangedSubtree`'s guard and
   *  `subtreeExpansionBounds`, both of which read it back from here instead
   *  of resolving again. */
  readonly maxDepth: number;
  readonly limiter: ConcurrencyLimiter;
  readonly nameOf: CursorName;
}

/**
 * Diff two raw tree contents recursively. `maxEntries` bounds the total
 * number of merge-join entries the walk may visit (default `MAX_FLAT_TREE_ENTRIES`,
 * the same cap `flattenRawTree` uses) — an explicit parameter rather than an
 * inlined literal so the guard is reachable from a test with a small cap. The
 * recursion depth is bounded separately, by the repository-local
 * `core.maxTreeDepth`, resolved once here.
 */
export async function diffRecursive(
  ctx: Context,
  a: Uint8Array | undefined,
  b: Uint8Array | undefined,
  maxEntries: number = MAX_FLAT_TREE_ENTRIES,
  nameOf: CursorName = cursorName,
): Promise<TreeDiff> {
  const state: DiffWalkState = {
    counter: { value: 0 },
    maxEntries,
    maxDepth: await resolveMaxTreeDepth(ctx),
    limiter: limiterFor(ctx, 'ioBound'),
    nameOf,
  };
  const changes = await diffRecursiveLevel(ctx, a, b, ROOT_CURSOR, state);
  return { changes };
}

/**
 * Merge-join one tree level via the raw byte-cursor diff, then expand only the
 * entries that actually differ. A TREESAME directory entry (identical oid+mode
 * on both sides) never reaches `expandLevelChange` — the merge-join already
 * drops it — so its subtree is never read or flattened, matching git's own
 * diff-tree pruning. Sibling directories that DO differ are expanded
 * concurrently via `boundedMapFor`, bounded to the ioBound policy's limit
 * in-flight reads PER LEVEL — nested levels each open their own bounded
 * batch, so the total in-flight count across a deep recursion is not itself
 * capped, only each level's own fan-out is. Object reads a directory
 * expansion issues BELOW that fan-out (subtree prefetch inside
 * `walkRawSubtree`) are bounded separately, by `state.limiter`.
 */
async function diffRecursiveLevel(
  ctx: Context,
  a: Uint8Array | undefined,
  b: Uint8Array | undefined,
  cursor: DiffCursor,
  state: DiffWalkState,
): Promise<DiffChange[]> {
  const levelChanges = diffRawTrees(a, b, ctx.hashConfig, state.nameOf).changes;
  state.counter.value += levelChanges.length;
  if (exceedsMaxTreeEntries(state.counter.value, state.maxEntries)) {
    // A one-at-a-time increment-then-check loop throws at the FIRST value
    // that exceeds the cap — always `maxEntries + 1`, regardless of how far
    // past it a whole-batch addition lands. Report that same value so a
    // multi-entry level batch stays byte-identical to the old per-entry loop.
    throw treeEntryLimitExceeded(state.maxEntries + 1, state.maxEntries);
  }
  const expanded = await boundedMapFor(ctx, 'ioBound', levelChanges, (change) =>
    expandLevelChange(ctx, change, cursor, state),
  );
  return expanded.flat();
}

async function expandLevelChange(
  ctx: Context,
  change: DiffChange,
  cursor: DiffCursor,
  state: DiffWalkState,
): Promise<DiffChange[]> {
  if (change.type === 'modify' && isDirectory(change.oldMode) && isDirectory(change.newMode)) {
    return diffChangedSubtree(ctx, change, cursor, state);
  }
  if (change.type === 'add' && isDirectory(change.newMode)) {
    return expandAddedSubtree(ctx, change.newId, joinPath(cursor.prefix, change.newPath), state);
  }
  if (change.type === 'delete' && isDirectory(change.oldMode)) {
    return expandDeletedSubtree(ctx, change.oldId, joinPath(cursor.prefix, change.oldPath), state);
  }
  return [withPrefix(change, cursor.prefix)];
}

/** Rewrite a leaf-level change's path field with the recursion prefix. Rename
 * and copy changes never reach here — the domain merge-join this feeds from
 * only emits add/delete/modify/type-change — but the switch stays exhaustive
 * over `DiffChange` so a future variant fails to compile, not silently drops. */
function withPrefix(change: DiffChange, prefix: string): DiffChange {
  if (prefix === '') return change;
  switch (change.type) {
    case 'add':
      return { ...change, newPath: joinPath(prefix, change.newPath) };
    case 'delete':
      return { ...change, oldPath: joinPath(prefix, change.oldPath) };
    case 'modify':
    case 'type-change':
      return { ...change, path: joinPath(prefix, change.path) };
    case 'rename':
    case 'copy':
      return change;
  }
}

/**
 * This descent was measured honouring `core.maxTreeDepth` to at least
 * 15000 (2026-08-15): a fixture one level past a cap of 15000 refuses cleanly
 * with `TREE_DEPTH_EXCEEDED` at depth 15001. Deeper than that is
 * unmeasured — no raw stack overflow was observed at any depth tried.
 */
async function diffChangedSubtree(
  ctx: Context,
  change: ModifyChange,
  cursor: DiffCursor,
  state: DiffWalkState,
): Promise<DiffChange[]> {
  if (exceedsMaxTreeDepth(cursor.depth, state.maxDepth)) {
    throw treeDepthExceeded(cursor.depth);
  }
  if (ancestryHas(cursor.oldStack, change.oldId)) throw treeCycleDetected(change.oldId);
  if (ancestryHas(cursor.newStack, change.newId)) throw treeCycleDetected(change.newId);

  const [oldContent, newContent] = await Promise.all([
    readRawTree(ctx, change.oldId),
    readRawTree(ctx, change.newId),
  ]);
  const nextCursor: DiffCursor = {
    prefix: joinPath(cursor.prefix, change.path),
    depth: cursor.depth + 1,
    oldStack: { id: change.oldId, parent: cursor.oldStack },
    newStack: { id: change.newId, parent: cursor.newStack },
  };
  return diffRecursiveLevel(ctx, oldContent, newContent, nextCursor, state);
}

function subtreeExpansionBounds(state: DiffWalkState): FlattenBounds {
  return { maxDepth: state.maxDepth, maxEntries: state.maxEntries };
}

/**
 * Expand a whole added/deleted subtree into one leaf change per ENTRY,
 * duplicates included — matching `git diff-tree -r`, which never
 * de-duplicates. `flattenTree`'s `Map` (last-name-wins) is the right shape
 * for worktree materialisation but collapses a duplicate-name tree into a
 * single entry, so this walks the raw bytes directly via `walkRawSubtree`
 * instead. `state.counter` is threaded straight into the walk so a diamond
 * DAG reached via more than one add/delete pays out of the SAME entry
 * budget `diffRecursiveLevel` itself counts against, not a fresh one per
 * subtree; `maxDepth` comes from `state.maxDepth`, the cap resolved once for
 * the whole diff operation.
 */
async function expandAddedSubtree(
  ctx: Context,
  id: ObjectId,
  prefix: string,
  state: DiffWalkState,
): Promise<AddChange[]> {
  const changes: AddChange[] = [];
  await walkRawSubtree(
    ctx,
    id,
    subtreeExpansionBounds(state),
    prefix,
    state.counter,
    (entry) => {
      changes.push(addLeaf(entry.path, entry));
    },
    state.limiter,
    state.nameOf,
  );
  return changes;
}

async function expandDeletedSubtree(
  ctx: Context,
  id: ObjectId,
  prefix: string,
  state: DiffWalkState,
): Promise<DeleteChange[]> {
  const changes: DeleteChange[] = [];
  await walkRawSubtree(
    ctx,
    id,
    subtreeExpansionBounds(state),
    prefix,
    state.counter,
    (entry) => {
      changes.push(deleteLeaf(entry.path, entry));
    },
    state.limiter,
    state.nameOf,
  );
  return changes;
}

function addLeaf(path: FilePath, entry: FlatTreeEntry): AddChange {
  return { type: 'add', newPath: path, newId: entry.id, newMode: entry.mode };
}

function deleteLeaf(path: FilePath, entry: FlatTreeEntry): DeleteChange {
  return { type: 'delete', oldPath: path, oldId: entry.id, oldMode: entry.mode };
}
