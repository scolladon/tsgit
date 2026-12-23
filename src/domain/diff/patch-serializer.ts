import type { TsgitError } from '../error.js';
import { decodeEscapingInvalid } from '../objects/encoding.js';
import { quoteCStyle } from '../path/quote-path.js';
import { type BinaryOverride, forcesBinary, sideIsBinary } from './binary-decision.js';
import type {
  AddChange,
  CopyChange,
  DeleteChange,
  DiffChange,
  ModifyChange,
  RenameChange,
  TypeChangeChange,
} from './diff-change.js';
import { invalidDiffInput, invalidHunkHeadingPattern } from './error.js';
import { compileHeading, type HeadingRule, hunkHeadings, type LineRule } from './hunk-heading.js';
import {
  type DiffAlgorithm,
  diffPresplitLinesForMode,
  type LineDiff,
  type LineHunk,
  splitLines,
} from './line-diff.js';
import { assertPatchTextFits, joinedLineLength, MAX_PATCH_TEXT_CHARS } from './patch-length.js';
import { MAX_SCORE, toSimilarityPercent } from './similarity.js';
import { isBlankLine, type LineKey, NONE_KEY } from './whitespace.js';

export interface PatchFile {
  readonly change: DiffChange;
  readonly oldContent?: Uint8Array;
  readonly newContent?: Uint8Array;
  /** Override the binary-vs-text decision for the PATCH surface. `'binary'` forces the
   *  `Binary files … differ` / binary-body branch; `'text'` forces the text-hunk branch
   *  even over NUL content; `undefined` uses the default `isBinary` content-sniff. */
  readonly patchBinaryOverride?: 'binary' | 'text';
  /** Override the numstat decision (consumed by computeStatFields via diff-trees, NOT by
   *  this serializer). Carried on PatchFile so a single resolve pass attaches both. */
  readonly numstatBinaryOverride?: 'binary' | 'text';
  /**
   * Raw pre-textconv bytes for the numstat/stat surface (consumed by diff-trees,
   * NOT by this serializer) — present whenever `applyTextconv` resolved a
   * driver, even when its command left the side untouched. git's
   * `builtin_diffstat` never calls `fill_textconv`, so `--numstat`/`--stat`
   * count these RAW bytes while `oldContent`/`newContent` above (the textconv
   * OUTPUT) still drive the patch hunk.
   */
  readonly numstatOldContent?: Uint8Array;
  readonly numstatNewContent?: Uint8Array;
}

/** A file whose binary-vs-text verdict the caller took side by side; each wins over `patchBinaryOverride`. */
export interface DrivenPatchFile extends PatchFile {
  readonly oldKind?: BinaryOverride;
  readonly newKind?: BinaryOverride;
  /** The verdict of the side an add or a delete does not have: git asks it too. */
  readonly absentKind?: BinaryOverride;
  /** The patterns of the diff driver that names the hunk headings; git's default rule without. */
  readonly heading?: HeadingRule;
  /** The rule of the added half of a type change, whose other half takes `heading`. */
  readonly addedHeading?: HeadingRule;
  /** The line matching the path's diff driver names; `myers` without. */
  readonly algorithm?: DiffAlgorithm;
}

interface SideVerdicts {
  readonly old: BinaryOverride | undefined;
  readonly new: BinaryOverride | undefined;
  readonly absent: BinaryOverride | undefined;
}

export interface PatchPathPrefix {
  readonly old: string;
  readonly new: string;
}

export interface PatchOptions {
  readonly contextLines?: number;
  readonly pathPrefix?: PatchPathPrefix;
  readonly lineKey?: LineKey;
  readonly ignoreBlankLines?: boolean;
}

/** How one rendering writes the parts of a patch git takes from the repository. */
interface RenderStyle extends PatchPathPrefix {
  /** The length git gives an id on an `index` line; the zero id goes through it too. */
  readonly abbreviate: (id: string) => string;
  /** How a name is written, together with its prefix where the line has one. */
  readonly quote: (name: string) => string;
  /** Whether a context line with no text is written empty, without its marker space. */
  readonly suppressBlankEmpty: boolean;
  /** The rule the hunk headings of the file are read by; the default one without. */
  readonly lineRule?: LineRule;
}

interface PatchStyle extends Pick<RenderStyle, 'abbreviate' | 'suppressBlankEmpty'> {
  /** Whether a name's bytes from 0x80 are written as they are, or escaped. */
  readonly highBytes: 'keep' | 'escape';
  /** `diff.indentHeuristic`: whether a group of changes is slid by indentation. */
  readonly indentHeuristic: boolean;
}

export interface RenderedPatch {
  readonly text: string;
  /** Why the text ends early: the pattern git stops at, where it stops. */
  readonly refusal?: TsgitError;
}

interface EmitOptions {
  readonly lineKey?: LineKey;
  readonly ignoreBlankLines?: boolean;
}

/** How the two sides are matched; kept apart from `EmitOptions`, which `computeHunks` makes public. */
interface MatchOptions extends EmitOptions {
  readonly algorithm?: DiffAlgorithm | undefined;
  readonly indentHeuristic?: boolean;
}

const OID_ABBREV_LENGTH = 7;
const DEFAULT_PREFIX: PatchPathPrefix = { old: 'a/', new: 'b/' };
const DEFAULT_CONTEXT_LINES = 3;
const NO_NEWLINE_MARKER = '\\ No newline at end of file';
const NEWLINE_CODE = 0x0a;

/**
 * Reject a path prefix that would break the unified-diff grammar: it is the caller's
 * own option, so a control character in it is a mistake, not a name to quote.
 */
function rejectUnsafePathChars(label: string, value: string): void {
  // Stryker disable next-line EqualityOperator: equivalent — `i <= value.length` adds one extra iteration at `i === value.length`, where `value.charCodeAt(value.length)` is NaN, which never equals any control-character code, so the extra pass is a no-op.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x00) {
      throw invalidDiffInput(`${label} contains control character (code ${code}) at index ${i}`);
    }
  }
}

function assertSafePrefix(prefix: PatchPathPrefix): void {
  rejectUnsafePathChars('pathPrefix.old', prefix.old);
  rejectUnsafePathChars('pathPrefix.new', prefix.new);
}

interface SplitContent {
  readonly lines: ReadonlyArray<string>;
  readonly hasTrailingNewline: boolean;
}

function splitContentLines(bytes: Uint8Array | undefined): SplitContent {
  if (bytes === undefined || bytes.length === 0) {
    // Stryker disable next-line BooleanLiteral: equivalent — `oldTotal`/`newTotal` is 0 whenever this branch runs, so no edit can ever satisfy `oldIndex === oldTotal - 1` (index -1 is impossible); the flag is only read behind that comparison, so its value here is unobservable.
    return { lines: [], hasTrailingNewline: true };
  }
  const rawLines = splitLines(bytes);
  const lines = rawLines.map(stripTrailingLf);
  const hasTrailingNewline = bytes[bytes.length - 1] === NEWLINE_CODE;
  return { lines, hasTrailingNewline };
}

function stripTrailingLf(bytes: Uint8Array): string {
  const end =
    // Stryker disable next-line EqualityOperator: equivalent — `bytes.length` is never negative, so `>= 0` is always true; when `bytes.length === 0` the right operand `bytes[-1] === NEWLINE_CODE` is `undefined === 10`, always false, so `end` still resolves to `bytes.length` exactly as the `> 0` guard gives.
    bytes.length > 0 && bytes[bytes.length - 1] === NEWLINE_CODE ? bytes.length - 1 : bytes.length;
  return decodeEscapingInvalid(bytes.subarray(0, end));
}

function shortOid(oid: string): string {
  return oid.slice(0, OID_ABBREV_LENGTH);
}

/** The missing side's id, as long as the ids of the repository the other side comes from. */
function zeroOidLike(id: string): string {
  return '0'.repeat(id.length);
}

function indexRange(oldId: string, newId: string, style: RenderStyle): string {
  return `index ${style.abbreviate(oldId)}..${style.abbreviate(newId)}`;
}

function oldSpelling(path: string, style: RenderStyle): string {
  return style.quote(`${style.old}${path}`);
}

function newSpelling(path: string, style: RenderStyle): string {
  return style.quote(`${style.new}${path}`);
}

function diffGitHeader(oldPath: string, newPath: string, style: RenderStyle): string {
  return `diff --git ${oldSpelling(oldPath, style)} ${newSpelling(newPath, style)}`;
}

/** git ends the name with a tab when a space would otherwise hide where it stops. */
function nameLine(marker: '---' | '+++', spelling: string): string {
  return `${marker} ${spelling}${spelling.includes(' ') ? '\t' : ''}`;
}

function oldNameLine(path: string, style: RenderStyle): string {
  return nameLine('---', oldSpelling(path, style));
}

function newNameLine(path: string, style: RenderStyle): string {
  return nameLine('+++', newSpelling(path, style));
}

function formatHunkHeader(
  oldStart: number,
  oldLen: number,
  newStart: number,
  newLen: number,
): string {
  const oldRange = oldLen === 1 ? `${oldStart}` : `${oldStart},${oldLen}`;
  const newRange = newLen === 1 ? `${newStart}` : `${newStart},${newLen}`;
  return `@@ -${oldRange} +${newRange} @@`;
}

function withHeading(header: string, heading: string): string {
  return heading === '' ? header : `${header} ${heading}`;
}

type EditKind = 'context' | 'delete' | 'insert';

interface Edit {
  readonly kind: EditKind;
  readonly oldIndex: number;
  readonly newIndex: number;
  readonly text: string;
}

export interface BodyLine {
  readonly kind: EditKind;
  readonly text: string;
  readonly trailingNoNewline: boolean;
}

export interface OutputHunk {
  readonly oldStart: number;
  readonly oldLen: number;
  readonly newStart: number;
  readonly newLen: number;
  readonly body: ReadonlyArray<BodyLine>;
}

function commonEditsFrom(hunk: LineHunk, newLines: ReadonlyArray<string>): Edit[] {
  const edits: Edit[] = [];
  for (let i = hunk.oursStart; i < hunk.oursEnd; i++) {
    // A context line is emitted from the post-image: identical to the pre-image
    // for a byte-exact match, but the new-side bytes when the match is only
    // whitespace-equal under a line-key mode (git emits context from the new side).
    const newIndex = hunk.theirsStart + (i - hunk.oursStart);
    edits.push({
      kind: 'context',
      oldIndex: i,
      newIndex,
      text: newLines[newIndex]!,
    });
  }
  return edits;
}

function deleteEditsFrom(hunk: LineHunk, oldLines: ReadonlyArray<string>): Edit[] {
  const edits: Edit[] = [];
  for (let i = hunk.oursStart; i < hunk.oursEnd; i++) {
    edits.push({
      kind: 'delete',
      oldIndex: i,
      newIndex: hunk.theirsStart,
      text: oldLines[i]!,
    });
  }
  return edits;
}

function insertEditsFrom(hunk: LineHunk, newLines: ReadonlyArray<string>): Edit[] {
  const edits: Edit[] = [];
  for (let i = hunk.theirsStart; i < hunk.theirsEnd; i++) {
    edits.push({
      kind: 'insert',
      oldIndex: hunk.oursEnd,
      newIndex: i,
      text: newLines[i]!,
    });
  }
  return edits;
}

function editsFromHunk(
  hunk: LineHunk,
  oldLines: ReadonlyArray<string>,
  newLines: ReadonlyArray<string>,
): Edit[] {
  if (hunk.kind === 'common') return commonEditsFrom(hunk, newLines);
  if (hunk.kind === 'ours-only') return deleteEditsFrom(hunk, oldLines);
  return insertEditsFrom(hunk, newLines);
}

function suppressBlankGroups(
  edits: ReadonlyArray<Edit>,
  ld: {
    readonly oursLines: ReadonlyArray<Uint8Array>;
    readonly theirsLines: ReadonlyArray<Uint8Array>;
  },
  key: LineKey,
): ReadonlyArray<Edit> {
  return edits.filter((edit) => {
    if (edit.kind === 'context') return true;
    const line =
      edit.kind === 'delete' ? ld.oursLines[edit.oldIndex] : ld.theirsLines[edit.newIndex];
    return line === undefined || !isBlankLine(line, key);
  });
}

function buildEdits(
  ld: LineDiff,
  oldLines: ReadonlyArray<string>,
  newLines: ReadonlyArray<string>,
  emit?: EmitOptions,
): ReadonlyArray<Edit> {
  const allEdits: Edit[] = [];
  for (const hunk of ld.hunks) {
    for (const edit of editsFromHunk(hunk, oldLines, newLines)) allEdits.push(edit);
  }
  if (emit?.ignoreBlankLines !== true) return allEdits;
  return suppressBlankGroups(allEdits, ld, emit.lineKey ?? NONE_KEY);
}

function isChange(kind: EditKind): boolean {
  return kind !== 'context';
}

interface Group {
  readonly first: number;
  readonly last: number;
}

function groupChangeIndices(edits: ReadonlyArray<Edit>, minGap: number): ReadonlyArray<Group> {
  const groups: Group[] = [];
  edits.forEach((edit, idx) => {
    if (!isChange(edit.kind)) return;
    const last = groups[groups.length - 1];
    if (last !== undefined && idx - last.last <= minGap) {
      groups[groups.length - 1] = { first: last.first, last: idx };
    } else {
      groups.push({ first: idx, last: idx });
    }
  });
  return groups;
}

interface HunkRange {
  readonly oldStart: number;
  readonly oldLen: number;
  readonly newStart: number;
  readonly newLen: number;
  readonly lastOldIdx: number;
  readonly lastNewIdx: number;
}

function computeRange(slice: ReadonlyArray<Edit>): HunkRange {
  let oldStart = 0;
  let newStart = 0;
  let oldLen = 0;
  let newLen = 0;
  let firstOldSeen = false;
  let firstNewSeen = false;
  // Stryker disable next-line UnaryOperator: equivalent — this sentinel is only compared via `edit.oldIndex === lastOldIdx`; if no edit in `slice` touches the old side, `isLastOld`'s own `edit.kind !== 'insert'` guard is already false for every edit, so the sentinel's value is never read.
  let lastOldIdx = -1;
  // Stryker disable next-line UnaryOperator: equivalent — symmetric to lastOldIdx above: unread whenever no edit touches the new side, since `isLastNew`'s `edit.kind !== 'delete'` guard is already false in that case.
  let lastNewIdx = -1;
  for (const edit of slice) {
    const touchesOld = edit.kind !== 'insert';
    const touchesNew = edit.kind !== 'delete';
    if (touchesOld) {
      if (!firstOldSeen) {
        oldStart = edit.oldIndex + 1;
        firstOldSeen = true;
      }
      oldLen++;
      lastOldIdx = edit.oldIndex;
    }
    if (touchesNew) {
      if (!firstNewSeen) {
        newStart = edit.newIndex + 1;
        firstNewSeen = true;
      }
      newLen++;
      lastNewIdx = edit.newIndex;
    }
  }
  // A group always has at least one change edit, so `slice` is non-empty here.
  if (oldLen === 0) oldStart = slice[0]!.oldIndex;
  if (newLen === 0) newStart = slice[0]!.newIndex;
  return { oldStart, oldLen, newStart, newLen, lastOldIdx, lastNewIdx };
}

interface NoNewlineCtx {
  readonly lastOldIdx: number;
  readonly lastNewIdx: number;
  readonly oldTotal: number;
  readonly newTotal: number;
  readonly oldHasTrailingNewline: boolean;
  readonly newHasTrailingNewline: boolean;
}

function trailingNoNewline(edit: Edit, ctx: NoNewlineCtx): boolean {
  const isLastOld =
    // Stryker disable next-line ConditionalExpression: equivalent — isLastOld is only read on the context and delete branches, where edit.kind is never 'insert', so this guard is already true wherever the value is observed; for an insert edit isLastOld is computed but never read.
    edit.kind !== 'insert' &&
    edit.oldIndex === ctx.lastOldIdx &&
    ctx.lastOldIdx === ctx.oldTotal - 1;
  const isLastNew =
    // Stryker disable next-line ConditionalExpression: equivalent — isLastNew is only read on the context and insert branches, where edit.kind is never 'delete', so this guard is already true wherever the value is observed; for a delete edit isLastNew is computed but never read.
    edit.kind !== 'delete' &&
    edit.newIndex === ctx.lastNewIdx &&
    ctx.lastNewIdx === ctx.newTotal - 1;
  // git renders a context line from the postimage and derives the no-newline
  // marker from the postimage's termination alone: once a whitespace-only
  // context match can straddle differing termination, the preimage side must
  // not be consulted here. The branch is kept rather than folded into the
  // fallthrough it currently agrees with: it is what states the rule for a
  // context line, and an insert-side change must not silently move it.
  // NOTE: forcing this branch's own condition false is therefore an equivalent mutant — a context edit falls past the `delete` test to the final return, which is this same expression. Left unannotated because three sibling ConditionalExpression mutants on this line are real, killed mutants, and Stryker's next-line disable can't distinguish one variant from another.
  if (edit.kind === 'context') return isLastNew && !ctx.newHasTrailingNewline;
  if (edit.kind === 'delete') return isLastOld && !ctx.oldHasTrailingNewline;
  return isLastNew && !ctx.newHasTrailingNewline;
}

function buildHunkFromGroup(
  group: Group,
  edits: ReadonlyArray<Edit>,
  contextLines: number,
  noNewlineCtx: Omit<NoNewlineCtx, 'lastOldIdx' | 'lastNewIdx'>,
): OutputHunk {
  const startIdx = Math.max(0, group.first - contextLines);
  const endIdx = Math.min(edits.length, group.last + contextLines + 1);
  const slice = edits.slice(startIdx, endIdx);
  const range = computeRange(slice);
  const fullCtx: NoNewlineCtx = {
    ...noNewlineCtx,
    lastOldIdx: range.lastOldIdx,
    lastNewIdx: range.lastNewIdx,
  };
  const body: BodyLine[] = slice.map((edit) => ({
    kind: edit.kind,
    text: edit.text,
    trailingNoNewline: trailingNoNewline(edit, fullCtx),
  }));
  return {
    oldStart: range.oldStart,
    oldLen: range.oldLen,
    newStart: range.newStart,
    newLen: range.newLen,
    body,
  };
}

function groupHunks(
  edits: ReadonlyArray<Edit>,
  contextLines: number,
  noNewlineCtx: Omit<NoNewlineCtx, 'lastOldIdx' | 'lastNewIdx'>,
): ReadonlyArray<OutputHunk> {
  // Stryker disable next-line ConditionalExpression: equivalent — when `edits` is empty, `groupChangeIndices`'s `forEach` is a no-op and returns an empty `groups` array, so the `groups.length === 0` guard below returns `[]` regardless of this early return.
  if (edits.length === 0) return [];
  const minGap = 2 * contextLines + 1;
  const groups = groupChangeIndices(edits, minGap);
  // Stryker disable next-line ConditionalExpression: equivalent — `groups.map(...)` on an empty array already evaluates to `[]`, so removing this early return does not change the result.
  if (groups.length === 0) return [];
  return groups.map((group) => buildHunkFromGroup(group, edits, contextLines, noNewlineCtx));
}

function prefixOf(kind: EditKind): string {
  if (kind === 'context') return ' ';
  if (kind === 'delete') return '-';
  return '+';
}

function renderLine({ kind, text }: BodyLine, { suppressBlankEmpty }: RenderStyle): string {
  if (suppressBlankEmpty && kind === 'context' && text === '') return '';
  return `${prefixOf(kind)}${text}`;
}

function renderHunkBody(body: ReadonlyArray<BodyLine>, style: RenderStyle): string[] {
  const out: string[] = [];
  for (const line of body) {
    out.push(renderLine(line, style));
    if (line.trailingNoNewline) out.push(NO_NEWLINE_MARKER);
  }
  return out;
}

function renderAddBlock(
  change: AddChange,
  content: Uint8Array | undefined,
  style: RenderStyle,
): string[] {
  const split = splitContentLines(content);
  const out: string[] = [];
  out.push(diffGitHeader(change.newPath, change.newPath, style));
  out.push(`new file mode ${change.newMode}`);
  out.push(indexRange(zeroOidLike(change.newId), change.newId, style));
  // git stops an empty file at its index line: no name lines, no hunk.
  if (split.lines.length === 0) return out;
  out.push('--- /dev/null');
  out.push(newNameLine(change.newPath, style));
  out.push(formatHunkHeader(0, 0, 1, split.lines.length));
  for (const line of split.lines) out.push(`+${line}`);
  if (!split.hasTrailingNewline) out.push(NO_NEWLINE_MARKER);
  return out;
}

function renderDeleteBlock(
  change: DeleteChange,
  content: Uint8Array | undefined,
  style: RenderStyle,
): string[] {
  const split = splitContentLines(content);
  const out: string[] = [];
  out.push(diffGitHeader(change.oldPath, change.oldPath, style));
  out.push(`deleted file mode ${change.oldMode}`);
  out.push(indexRange(change.oldId, zeroOidLike(change.oldId), style));
  // git stops an empty file at its index line: no name lines, no hunk.
  if (split.lines.length === 0) return out;
  out.push(oldNameLine(change.oldPath, style));
  out.push('+++ /dev/null');
  out.push(formatHunkHeader(1, split.lines.length, 0, 0));
  for (const line of split.lines) out.push(`-${line}`);
  if (!split.hasTrailingNewline) out.push(NO_NEWLINE_MARKER);
  return out;
}

interface SameKindChange {
  readonly path: string;
  readonly oldId: string;
  readonly newId: string;
  readonly oldMode: string;
  readonly newMode: string;
}

function changeToCommon(change: ModifyChange): SameKindChange {
  return {
    path: change.path,
    oldId: change.oldId,
    newId: change.newId,
    oldMode: change.oldMode,
    newMode: change.newMode,
  };
}

function modePreamble(common: SameKindChange, style: RenderStyle): string[] {
  const sameMode = common.oldMode === common.newMode;
  const modes = sameMode ? [] : [`old mode ${common.oldMode}`, `new mode ${common.newMode}`];
  // git prints no index line for one blob on both sides.
  if (common.oldId === common.newId) return modes;
  const index = indexRange(common.oldId, common.newId, style);
  return [...modes, sameMode ? `${index} ${common.newMode}` : index];
}

function binaryLine(oldName: string, newName: string): string {
  return `Binary files ${oldName} and ${newName} differ`;
}

/** A modify has both sides, so both are named however short one is. */
function renderBinaryBody(common: SameKindChange, style: RenderStyle): string[] {
  return [binaryLine(oldSpelling(common.path, style), newSpelling(common.path, style))];
}

function eitherSideIsBinary(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  verdicts: SideVerdicts | undefined,
): boolean {
  return sideIsBinary(oldBytes, verdicts?.old) || sideIsBinary(newBytes, verdicts?.new);
}

/**
 * Group the line-level diff of two blobs into unified-diff hunks (the shared
 * core behind both the unified-diff serializer and range-diff's `## ` text). Each
 * hunk carries its old/new line spans and a typed body (`context`/`delete`/
 * `insert`). The `@@ -a,b +c,d @@` line numbers and the body prefixes are the
 * caller's to render.
 */
export function computeHunks(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  contextLines: number,
  options?: EmitOptions,
): ReadonlyArray<OutputHunk> {
  return diffHunks(oldBytes, newBytes, contextLines, options).hunks;
}

interface DiffedHunks {
  readonly hunks: ReadonlyArray<OutputHunk>;
  /** The old side as the diff split it, where the hunk headings are read. */
  readonly oldLines: ReadonlyArray<Uint8Array>;
}

function diffHunks(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  contextLines: number,
  options?: MatchOptions,
): DiffedHunks {
  const oldSplit = splitContentLines(oldBytes);
  const newSplit = splitContentLines(newBytes);
  const ld = diffPresplitLinesForMode(
    splitLines(oldBytes),
    splitLines(newBytes),
    options?.algorithm ?? 'myers',
    options,
  );
  const edits = buildEdits(ld, oldSplit.lines, newSplit.lines, options);
  const hunks = groupHunks(edits, contextLines, {
    oldTotal: oldSplit.lines.length,
    newTotal: newSplit.lines.length,
    oldHasTrailingNewline: oldSplit.hasTrailingNewline,
    newHasTrailingNewline: newSplit.hasTrailingNewline,
  });
  return { hunks, oldLines: ld.oursLines };
}

function renderHunks({ hunks, oldLines }: DiffedHunks, style: RenderStyle): string[] {
  const headings = hunkHeadings(oldLines, hunks, style.lineRule);
  return hunks.flatMap((hunk, index) => [
    withHeading(
      formatHunkHeader(hunk.oldStart, hunk.oldLen, hunk.newStart, hunk.newLen),
      headings[index]!,
    ),
    ...renderHunkBody(hunk.body, style),
  ]);
}

function renderTextBody(
  common: SameKindChange,
  style: RenderStyle,
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  contextLines: number,
  emit?: EmitOptions,
): string[] {
  const diffed = diffHunks(oldBytes, newBytes, contextLines, emit);
  // Every change blank-suppressed: emit no body so the modify caller drops the
  // whole file (empty document). A non-suppressed empty diff still emits ---/+++.
  if (diffed.hunks.length === 0 && emit?.ignoreBlankLines === true) return [];
  const out: string[] = [];
  out.push(oldNameLine(common.path, style));
  out.push(newNameLine(common.path, style));
  for (const line of renderHunks(diffed, style)) out.push(line);
  return out;
}

function renderSameKindBlock(
  common: SameKindChange,
  style: RenderStyle,
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  contextLines: number,
  emit?: EmitOptions,
  verdicts?: SideVerdicts,
): string[] {
  if (common.oldId !== common.newId && !eitherSideIsBinary(oldBytes, newBytes, verdicts)) {
    const body = renderTextBody(common, style, oldBytes, newBytes, contextLines, emit);
    if (body.length === 0) return [];
    const out: string[] = [];
    out.push(diffGitHeader(common.path, common.path, style));
    for (const line of modePreamble(common, style)) out.push(line);
    for (const line of body) out.push(line);
    return out;
  }
  const out: string[] = [];
  out.push(diffGitHeader(common.path, common.path, style));
  for (const line of modePreamble(common, style)) out.push(line);
  if (common.oldId === common.newId) return out;
  for (const line of renderBinaryBody(common, style)) out.push(line);
  return out;
}

/**
 * Render the block for a broken modify (dissimilarity index <p>% in place of
 * the normal index-line predecessor, then the index line and full D/A hunk).
 * A broken modify is one where -B kept it as a modify with a dissimilarity datum.
 */
function renderBrokenModifyBlock(
  change: ModifyChange & { readonly broken: NonNullable<ModifyChange['broken']> },
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
  verdicts?: SideVerdicts,
): string[] {
  const broken = change.broken;
  const common = changeToCommon(change);
  const out: string[] = [];
  out.push(diffGitHeader(common.path, common.path, style));
  out.push(`dissimilarity index ${toSimilarityPercent(broken.score)}%`);
  // Index line: with mode suffix when oldMode === newMode, without when they differ.
  const base = indexRange(common.oldId, common.newId, style);
  out.push(common.oldMode === common.newMode ? `${base} ${common.newMode}` : base);
  const body = eitherSideIsBinary(oldBytes, newBytes, verdicts)
    ? renderBinaryBody(common, style)
    : renderTextBody(common, style, oldBytes, newBytes, contextLines, emit);
  for (const line of body) out.push(line);
  return out;
}

function renderModifyBlock(
  change: ModifyChange,
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
  verdicts?: SideVerdicts,
): string[] {
  if (change.broken !== undefined) {
    return renderBrokenModifyBlock(
      change as ModifyChange & { readonly broken: NonNullable<ModifyChange['broken']> },
      oldBytes,
      newBytes,
      style,
      contextLines,
      emit,
      verdicts,
    );
  }
  return renderSameKindBlock(
    changeToCommon(change),
    style,
    oldBytes,
    newBytes,
    contextLines,
    emit,
    verdicts,
  );
}

/** An empty file added or deleted has no binary line, whatever its attributes say. */
function addsOrDropsBinary(
  bytes: Uint8Array,
  own: BinaryOverride | undefined,
  absent: BinaryOverride | undefined,
): boolean {
  return bytes.length > 0 && (forcesBinary(absent) || sideIsBinary(bytes, own));
}

/**
 * Whether git calls the change of `file` binary, in either block of a type change. A patch id asks
 * this to know which object ids to add, and must answer as the rendered patch does.
 */
export function isBinaryChange(file: DrivenPatchFile): boolean {
  const verdicts = verdictsOf(file);
  const oldBytes = file.oldContent ?? new Uint8Array(0);
  const newBytes = file.newContent ?? new Uint8Array(0);
  const addsBinary = () => addsOrDropsBinary(newBytes, verdicts.new, verdicts.absent);
  const dropsBinary = () => addsOrDropsBinary(oldBytes, verdicts.old, verdicts.absent);
  if (file.change.type === 'add') return addsBinary();
  if (file.change.type === 'delete') return dropsBinary();
  if (file.change.type === 'type-change') return dropsBinary() || addsBinary();
  return eitherSideIsBinary(oldBytes, newBytes, verdicts);
}

/** A file git renders as one `diff --git` block. */
type BlockFile = DrivenPatchFile & { readonly change: Exclude<DiffChange, TypeChangeChange> };

const headedBy = (heading: HeadingRule | undefined): Pick<DrivenPatchFile, 'heading'> =>
  heading === undefined ? {} : { heading };

/** git renders a type change as a deletion of the old kind, then an addition of the new kind. */
function blockFilesOf(file: DrivenPatchFile): ReadonlyArray<BlockFile> {
  const { change, heading, addedHeading, ...rest } = file;
  if (change.type !== 'type-change') return [{ ...rest, change, ...headedBy(heading) }];
  const { path, oldId, oldMode, newId, newMode } = change;
  const deleted: DeleteChange = { type: 'delete', oldPath: path, oldId, oldMode };
  const added: AddChange = { type: 'add', newPath: path, newId, newMode };
  return [
    { ...rest, change: deleted, ...headedBy(heading) },
    { ...rest, change: added, ...headedBy(addedHeading) },
  ];
}

interface TwoPathChange {
  readonly oldPath: string;
  readonly newPath: string;
  readonly oldId: string;
  readonly newId: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly similarity: { readonly score: number };
}

function twoPathIndexLine(change: TwoPathChange, style: RenderStyle): string {
  const base = indexRange(change.oldId, change.newId, style);
  // Mode suffix is present ONLY when old and new modes are equal; a rename that
  // also changes the mode carries its modes in the preamble instead.
  return change.oldMode === change.newMode ? `${base} ${change.newMode}` : base;
}

function renderTwoPathBody(
  change: TwoPathChange,
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
  verdicts?: SideVerdicts,
): string[] {
  const out: string[] = [];
  out.push(twoPathIndexLine(change, style));
  if (eitherSideIsBinary(oldBytes, newBytes, verdicts)) {
    out.push(binaryLine(oldSpelling(change.oldPath, style), newSpelling(change.newPath, style)));
    return out;
  }
  const diffed = diffHunks(oldBytes, newBytes, contextLines, emit);
  // Blank-suppressed body: keep the index line, omit ---/+++ and hunks (git keeps the
  // rename/copy header + index when the body vanishes). A non-suppressed empty diff
  // still emits ---/+++.
  if (diffed.hunks.length === 0 && emit?.ignoreBlankLines === true) return out;
  out.push(oldNameLine(change.oldPath, style));
  out.push(newNameLine(change.newPath, style));
  for (const line of renderHunks(diffed, style)) out.push(line);
  return out;
}

function renderTwoPathBlock(
  change: TwoPathChange,
  keyword: 'rename' | 'copy',
  file: DrivenPatchFile,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
): string[] {
  const header: string[] = [];
  header.push(diffGitHeader(change.oldPath, change.newPath, style));
  // The mode preamble PRECEDES the similarity line when the modes differ.
  if (change.oldMode !== change.newMode) {
    header.push(`old mode ${change.oldMode}`);
    header.push(`new mode ${change.newMode}`);
  }
  header.push(`similarity index ${toSimilarityPercent(change.similarity.score)}%`);
  header.push(`${keyword} from ${style.quote(change.oldPath)}`);
  header.push(`${keyword} to ${style.quote(change.newPath)}`);
  // An exact rename or copy (100%) stops here — no index line, no hunk.
  if (change.similarity.score === MAX_SCORE) return header;
  const body = renderTwoPathBody(
    change,
    file.oldContent ?? new Uint8Array(0),
    file.newContent ?? new Uint8Array(0),
    style,
    contextLines,
    emit,
    verdictsOf(file),
  );
  return [...header, ...body];
}

function renderRenameBlock(
  change: RenameChange,
  file: DrivenPatchFile,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
): string[] {
  return renderTwoPathBlock(change, 'rename', file, style, contextLines, emit);
}

function renderCopyBlock(
  change: CopyChange,
  file: DrivenPatchFile,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
): string[] {
  return renderTwoPathBlock(change, 'copy', file, style, contextLines, emit);
}

function renderAddBinary(change: AddChange, style: RenderStyle): string[] {
  return [
    diffGitHeader(change.newPath, change.newPath, style),
    `new file mode ${change.newMode}`,
    indexRange(zeroOidLike(change.newId), change.newId, style),
    binaryLine('/dev/null', newSpelling(change.newPath, style)),
  ];
}

function renderDeleteBinary(change: DeleteChange, style: RenderStyle): string[] {
  return [
    diffGitHeader(change.oldPath, change.oldPath, style),
    `deleted file mode ${change.oldMode}`,
    indexRange(change.oldId, zeroOidLike(change.oldId), style),
    binaryLine(oldSpelling(change.oldPath, style), '/dev/null'),
  ];
}

function verdictsOf(file: DrivenPatchFile): SideVerdicts {
  return {
    old: file.oldKind ?? file.patchBinaryOverride,
    new: file.newKind ?? file.patchBinaryOverride,
    absent: file.absentKind,
  };
}

function renderFile(
  file: BlockFile,
  style: RenderStyle,
  contextLines: number,
  emit?: EmitOptions,
): string[] {
  const change = file.change;
  const verdicts = verdictsOf(file);
  if (change.type === 'add') {
    const newBytes = file.newContent ?? new Uint8Array(0);
    if (addsOrDropsBinary(newBytes, verdicts.new, verdicts.absent))
      return renderAddBinary(change, style);
    return renderAddBlock(change, file.newContent, style);
  }
  if (change.type === 'delete') {
    const oldBytes = file.oldContent ?? new Uint8Array(0);
    if (addsOrDropsBinary(oldBytes, verdicts.old, verdicts.absent))
      return renderDeleteBinary(change, style);
    return renderDeleteBlock(change, file.oldContent, style);
  }
  if (change.type === 'rename') return renderRenameBlock(change, file, style, contextLines, emit);
  if (change.type === 'copy') return renderCopyBlock(change, file, style, contextLines, emit);
  // `modify` is the only remaining case; the discriminated union is exhaustive.
  return renderModifyBlock(
    change,
    file.oldContent ?? new Uint8Array(0),
    file.newContent ?? new Uint8Array(0),
    style,
    contextLines,
    emit,
    verdicts,
  );
}

function resolveContextLines(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CONTEXT_LINES;
  if (!Number.isInteger(value) || value < 0) {
    throw invalidDiffInput(`contextLines must be a non-negative integer; got ${value}`);
  }
  return value;
}

function buildEmitOptions(opts: PatchOptions | undefined): EmitOptions | undefined {
  if (opts === undefined) return undefined;
  const lineKey = opts.lineKey;
  const ignoreBlankLines = opts.ignoreBlankLines;
  if (lineKey !== undefined && ignoreBlankLines === true) {
    return { lineKey, ignoreBlankLines: true };
  }
  if (lineKey !== undefined) return { lineKey };
  if (ignoreBlankLines === true) return { ignoreBlankLines: true };
  return undefined;
}

/**
 * git's test before it reads a heading pattern. A side that is not binary reaches the pattern
 * however little there is to head: an empty file, a new mode alone, an exact rename.
 */
function takesBinaryBranch(file: BlockFile): boolean {
  const verdicts = verdictsOf(file);
  const oldBytes = file.oldContent ?? new Uint8Array(0);
  const newBytes = file.newContent ?? new Uint8Array(0);
  const absentBinary = forcesBinary(verdicts.absent);
  if (file.change.type === 'add') return absentBinary || sideIsBinary(newBytes, verdicts.new);
  if (file.change.type === 'delete') return absentBinary || sideIsBinary(oldBytes, verdicts.old);
  return eitherSideIsBinary(oldBytes, newBytes, verdicts);
}

type HeadingCompiler = (heading: HeadingRule) => ReturnType<typeof compileHeading>;

/** Compiles each distinct value once, when a block first asks for it. */
function headingCompiler(): HeadingCompiler {
  const compiled = new Map<string, ReturnType<typeof compileHeading>>();
  return (heading) => {
    const key = `${heading.dialect}:${heading.patterns}`;
    const known = compiled.get(key);
    if (known !== undefined) return known;
    const compilation = compileHeading(heading);
    compiled.set(key, compilation);
    return compilation;
  };
}

/** What git has written of a block when its pattern stops it: none of a plain modify, else the header. */
function headerBeforeRefusal(
  change: BlockFile['change'],
  lines: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const plainModify =
    change.type === 'modify' && change.broken === undefined && change.oldMode === change.newMode;
  if (plainModify) return [];
  const names = lines.findIndex((line) => line.startsWith('--- '));
  return names === -1 ? lines : lines.slice(0, names);
}

interface Block {
  readonly lines: ReadonlyArray<string>;
  readonly refusal?: TsgitError;
}

function renderBlock(
  file: BlockFile,
  style: RenderStyle,
  compile: HeadingCompiler,
  contextLines: number,
  emit: MatchOptions,
): Block {
  const { heading } = file;
  const rule = heading === undefined || takesBinaryBranch(file) ? undefined : compile(heading);
  if (rule?.kind !== 'invalid') {
    const headed = rule === undefined ? style : { ...style, lineRule: rule.headingOf };
    return { lines: renderFile(file, headed, contextLines, emit) };
  }
  const lines = renderFile(file, style, contextLines, emit);
  return {
    lines: headerBeforeRefusal(file.change, lines),
    refusal: invalidHunkHeadingPattern(rule.pattern, rule.reason),
  };
}

/** Each line ends with its own `\n`; no line at all is the empty document. */
function joinLines(lines: ReadonlyArray<string>): string {
  // Stryker disable next-line ConditionalExpression: equivalent — when `lines` is empty the fallthrough joins [''], and [''].join('\n') === '', so both branches return ''.
  if (lines.length === 0) return '';
  return [...lines, ''].join('\n');
}

function renderBlocks(
  files: ReadonlyArray<DrivenPatchFile>,
  style: RenderStyle,
  contextLines: number,
  emit: MatchOptions | undefined,
  maxChars: number,
): RenderedPatch {
  const lines: string[] = [];
  // Each line carries its own '\n' separator, and the trailing one `joinLines` adds
  // consumes the last — so this running sum is exactly the joined length.
  let chars = 0;
  const compile = headingCompiler();
  // git keeps the last algorithm a driver named for every block after it, whatever that block shows.
  let algorithm: DiffAlgorithm | undefined;
  for (const file of files.flatMap(blockFilesOf)) {
    algorithm = file.algorithm ?? algorithm;
    const block = renderBlock(file, style, compile, contextLines, { ...emit, algorithm });
    for (const line of block.lines) {
      lines.push(line);
      chars += joinedLineLength(line);
      // Checked here, not after the loop: asserting on the total would let the
      // whole line array accumulate first, turning an out-of-memory crash into
      // a refusal only once the memory had already been spent. This refuses on
      // the line that crosses the bound.
      assertPatchTextFits(chars, maxChars);
    }
    if (block.refusal !== undefined) return { text: joinLines(lines), refusal: block.refusal };
  }
  return { text: joinLines(lines) };
}

const quoteName = (name: string): string => quoteCStyle(name, 'escape');

/** What a rendering that asks the repository for nothing writes ids, names and blank lines with. */
const FIXED_STYLE: Omit<RenderStyle, keyof PatchPathPrefix> = {
  abbreviate: shortOid,
  quote: quoteName,
  suppressBlankEmpty: false,
};

export function renderPatch(files: ReadonlyArray<PatchFile>, opts?: PatchOptions): string {
  return renderPatchWithBound(files, opts, MAX_PATCH_TEXT_CHARS);
}

// Test-only seam: every production call site goes through `renderPatch` above,
// which always runs at the engine's own string ceiling. This direct-bound entry
// lets unit tests pin the refusal — and the running character count feeding it —
// at a small bound, instead of rendering the half a gigabyte of patch text the
// real ceiling would take. Deliberately not re-exported from
// domain/diff/index.ts or public-types.ts: it must never become public API.
export function renderPatchWithBound(
  files: ReadonlyArray<PatchFile>,
  opts: PatchOptions | undefined,
  maxChars: number,
): string {
  const contextLines = resolveContextLines(opts?.contextLines);
  // Stryker disable next-line ConditionalExpression: equivalent — an empty `files` array leaves `lines` empty in `renderBlocks`, whose `lines.length === 0` guard returns `''` regardless of this early return.
  if (files.length === 0) return '';
  const prefix = opts?.pathPrefix ?? DEFAULT_PREFIX;
  assertSafePrefix(prefix);
  const style: RenderStyle = { ...FIXED_STYLE, ...prefix };
  return renderBlocks(files, style, contextLines, buildEmitOptions(opts), maxChars).text;
}

/**
 * The text a patch id is taken over. git matches its lines by `myers` without the indent
 * heuristic, whatever the config and the drivers say, so the files carry no `algorithm`.
 */
export function renderPatchForId(files: ReadonlyArray<DrivenPatchFile>): string {
  const style: RenderStyle = { ...FIXED_STYLE, ...DEFAULT_PREFIX };
  const emit = { indentHeuristic: false };
  return renderBlocks(files, style, DEFAULT_CONTEXT_LINES, emit, MAX_PATCH_TEXT_CHARS).text;
}

/** `renderPatch` with git's repository-dependent choices handed in by a command. */
export function renderPatchAbbreviated(
  files: ReadonlyArray<DrivenPatchFile>,
  style: PatchStyle,
): RenderedPatch {
  const quote = (name: string): string => quoteCStyle(name, style.highBytes);
  const { abbreviate, suppressBlankEmpty } = style;
  const render: RenderStyle = { ...DEFAULT_PREFIX, abbreviate, quote, suppressBlankEmpty };
  const emit = { indentHeuristic: style.indentHeuristic };
  return renderBlocks(files, render, DEFAULT_CONTEXT_LINES, emit, MAX_PATCH_TEXT_CHARS);
}
