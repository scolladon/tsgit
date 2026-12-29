/**
 * Git-byte-faithful `.git/sequencer/` state for a multi-pick `cherry-pick`
 * (and, later, `revert`/`rebase`). Files match real git exactly:
 *
 * - `head`         — pre-sequence HEAD `<oid>\n` (abort target; immutable).
 * - `todo`         — `pick <oid> <subject>\n` lines; line 0 is the current/next
 *                    instruction. Written with git's abbreviated oids; reads resolve
 *                    either form via `resolveOidPrefix`.
 * - `abort-safety` — current HEAD `<oid>\n` (advances per completed pick).
 * - `opts`         — git-config `[options]` with non-default keys only.
 *
 * Verified against git: no `done` file, no `opts` file when all options default,
 * no sequencer dir at all for a single-commit pick.
 */
import {
  configInvalidEnumValue,
  configMissingValue,
  invalidSequencerTodo,
} from '../../../domain/commands/error.js';
import { ObjectId } from '../../../domain/objects/index.js';
import {
  parseTodo,
  serializeTodo,
  type TodoCommand,
  type TodoEntry,
} from '../../../domain/sequencer/index.js';
import type { Context } from '../../../ports/context.js';
import { abbreviationOf, type KnownAbbreviations } from '../../primitives/abbreviate-object-id.js';
import {
  findEntriesIn,
  type LocatedConfigEntry,
  parseIniSections,
} from '../../primitives/config-read.js';
import { readEscapedText, writeEscapedText } from '../../primitives/internal/escaped-text-file.js';
import { resolveOidPrefix } from '../../primitives/resolve-oid-prefix.js';
import { type SequencerCleanup, sequencerCleanupMode } from './commit-hooks.js';

export interface SequencerOpts {
  readonly recordOrigin: boolean;
  readonly allowEmpty: boolean;
  readonly noCommit: boolean;
  /** The cleanup mode the sequence started under; absent when the config named none. */
  readonly cleanup?: SequencerCleanup | undefined;
}

export interface ResolvedTodoEntry {
  readonly command: TodoCommand;
  readonly oid: ObjectId;
  readonly subject: string;
  /** The id as the todo on disk spells it; a line written back keeps it. */
  readonly written?: string;
}

const seqDir = (ctx: Context): string => `${ctx.layout.gitDir}/sequencer`;
const headPath = (ctx: Context): string => `${seqDir(ctx)}/head`;
const todoPath = (ctx: Context): string => `${seqDir(ctx)}/todo`;
const abortSafetyPath = (ctx: Context): string => `${seqDir(ctx)}/abort-safety`;
const optsPath = (ctx: Context): string => `${seqDir(ctx)}/opts`;

export const writeSequencerHead = (ctx: Context, headId: ObjectId): Promise<void> =>
  ctx.fs.writeUtf8(headPath(ctx), `${headId}\n`);

/** An id file of the sequencer; git refuses to go on with one it cannot read, an empty one included. */
const readSequencerOid = async (ctx: Context, path: string): Promise<ObjectId | undefined> =>
  (await ctx.fs.exists(path))
    ? ObjectId.from((await ctx.fs.readUtf8(path)).trim().toLowerCase())
    : undefined;

export const readSequencerHead = (ctx: Context): Promise<ObjectId | undefined> =>
  readSequencerOid(ctx, headPath(ctx));

export const writeAbortSafety = (ctx: Context, headId: ObjectId): Promise<void> =>
  ctx.fs.writeUtf8(abortSafetyPath(ctx), `${headId}\n`);

export const readAbortSafety = (ctx: Context): Promise<ObjectId | undefined> =>
  readSequencerOid(ctx, abortSafetyPath(ctx));

const abbreviatedEntry = async (
  ctx: Context,
  entry: ResolvedTodoEntry,
  known: KnownAbbreviations | undefined,
): Promise<TodoEntry> => ({
  ...entry,
  oid: entry.written ?? (await abbreviationOf(ctx, known, entry.oid)),
});

/** Write the todo work-list with git's unique abbreviation of each id; reads resolve either form. */
export const writeSequencerTodo = async (
  ctx: Context,
  entries: ReadonlyArray<ResolvedTodoEntry>,
  known?: KnownAbbreviations,
): Promise<void> => {
  const abbreviated = await Promise.all(
    entries.map((entry) => abbreviatedEntry(ctx, entry, known)),
  );
  await writeEscapedText(ctx, todoPath(ctx), serializeTodo(abbreviated));
};

/** The todo's lines with their ids as written, not looked up; `undefined` when absent. */
export const readTodoLines = async (
  ctx: Context,
): Promise<ReadonlyArray<TodoEntry> | undefined> => {
  const path = todoPath(ctx);
  if (!(await ctx.fs.exists(path))) return undefined;
  return parseTodo(await readEscapedText(ctx, path));
};

/**
 * Read the todo, resolving each (possibly abbreviated) oid to a full ObjectId.
 * Returns `undefined` when absent. A line referencing an unresolvable oid is a
 * corrupt todo → `INVALID_SEQUENCER_TODO`.
 */
export const readSequencerTodo = async (
  ctx: Context,
): Promise<ReadonlyArray<ResolvedTodoEntry> | undefined> => {
  const parsed = await readTodoLines(ctx);
  if (parsed === undefined) return undefined;
  const resolved: ResolvedTodoEntry[] = [];
  for (const entry of parsed) {
    const oid = await resolveOidPrefix(ctx, entry.oid);
    if (oid === undefined) throw invalidSequencerTodo(`cannot resolve commit ${entry.oid}`);
    resolved.push({ ...entry, oid, written: entry.oid });
  }
  return resolved;
};

const CLEANUP_KEY = 'default-msg-cleanup';

/** git's `save_opts` order: `no-commit`, `allow-empty`, `record-origin`, `default-msg-cleanup`. */
const serializeOpts = (opts: SequencerOpts): string => {
  let body = '[options]\n';
  if (opts.noCommit) body += '\tno-commit = true\n';
  if (opts.allowEmpty) body += '\tallow-empty = true\n';
  if (opts.recordOrigin) body += '\trecord-origin = true\n';
  if (opts.cleanup !== undefined) body += `\t${CLEANUP_KEY} = ${opts.cleanup}\n`;
  return body;
};

/** Write `opts` only when at least one option is non-default (matches git). */
export const writeSequencerOpts = async (ctx: Context, opts: SequencerOpts): Promise<void> => {
  const isDefault =
    !opts.noCommit && !opts.recordOrigin && !opts.allowEmpty && opts.cleanup === undefined;
  if (isDefault) return;
  await ctx.fs.writeUtf8(optsPath(ctx), serializeOpts(opts));
};

const hasTrueKey = (sections: ReturnType<typeof parseIniSections>, key: string): boolean =>
  sections.some(
    (s) =>
      s.section.toLowerCase() === 'options' &&
      s.entries.some(
        (e) =>
          e.key.toLowerCase() === key &&
          // Stryker disable next-line ConditionalExpression: equivalent — sequencer opts files are git/tsgit-written as `key = value` and never carry a valueless `[options]` entry, so `e.value` is never null here; this is a type-narrowing guard whose false branch is unreachable for faithful input.
          e.value !== null &&
          e.value.toLowerCase() === 'true',
      ),
  );

/** The mode one entry stores; git reads `default` there as it does for an edited message: `strip`. */
const cleanupModeOf = ({ key, source, line, value }: LocatedConfigEntry): SequencerCleanup => {
  if (value === null) throw configMissingValue(key, source, line);
  const mode = sequencerCleanupMode(value === 'default' ? 'strip' : value);
  if (mode === undefined) throw configInvalidEnumValue(key, source, value, line);
  return mode;
};

/** Every stored entry is checked, in file order, and the last one wins. */
const storedCleanup = (raw: string, path: string): SequencerCleanup | undefined =>
  findEntriesIn(raw, path, 'options', CLEANUP_KEY).map(cleanupModeOf).at(-1);

export const readSequencerOpts = async (ctx: Context): Promise<SequencerOpts> => {
  const path = optsPath(ctx);
  if (!(await ctx.fs.exists(path))) {
    return { recordOrigin: false, allowEmpty: false, noCommit: false };
  }
  const raw = await ctx.fs.readUtf8(path);
  const sections = parseIniSections(raw, path);
  const cleanup = storedCleanup(raw, path);
  return {
    noCommit: hasTrueKey(sections, 'no-commit'),
    recordOrigin: hasTrueKey(sections, 'record-origin'),
    allowEmpty: hasTrueKey(sections, 'allow-empty'),
    ...(cleanup !== undefined && { cleanup }),
  };
};

/** Remove the whole `.git/sequencer/` directory. Idempotent. */
export const clearSequencer = async (ctx: Context): Promise<void> => {
  const dir = seqDir(ctx);
  // Stryker disable next-line ConditionalExpression: equivalent — `rmRecursive` is itself a no-op on an absent path (proven by the "directory is absent → no-op" test), so the existence guard is a pure optimisation; dropping it (always calling `rmRecursive`) leaves the observable result unchanged.
  if (await ctx.fs.exists(dir)) {
    await ctx.fs.rmRecursive(dir);
  }
};
