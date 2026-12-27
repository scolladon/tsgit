/**
 * Git-byte-faithful `.git/rebase-merge/` state for a non-interactive `rebase`
 * (the merge backend). Every file the backend writes is reproduced exactly so a
 * tsgit-stopped rebase is resumable by `git rebase --continue` and vice-versa
 * (R-229). `.git/REBASE_HEAD` is written alongside; like git, only the start of a
 * todo line (or an abort) deletes it, so it outlives the state directory.
 *
 * Files: `head-name` (`refs/heads/<b>` | `detached HEAD`), `onto`, `orig-head`,
 * `git-rebase-todo` (remaining) + `git-rebase-todo.backup`, `done`, `message`,
 * `author-script`, `end`, `msgnum`, `interactive` (empty), `rewritten-list`,
 * `patch`, `drop_redundant_commits`/`no-reschedule-failed-exec` (empty),
 * `stopped-sha`. `drop_redundant_commits` is written once, by a flat start (git's
 * `--empty=drop` default); `rewritten-list` only once a rewrite is recorded.
 */

import { invalidSequencerTodo } from '../../../domain/commands/error.js';
import type { ObjectId, RefName } from '../../../domain/objects/index.js';
import {
  type AuthorIdentity,
  type FixupMessage,
  parseAuthorScript,
  parseRebaseTodo,
  parseRebaseTodoLines,
  type RebaseBackupHeader,
  type RebaseLabelLine,
  type RebaseResetLine,
  type RebaseTodoAction,
  type RebaseTodoLine,
  rebaseTodoBackup,
  type SourcedTodoLine,
  serializeAuthorScript,
  serializeRebaseTodo,
  sourceTextOf,
  withConsumedTodo,
  withTodoTail,
} from '../../../domain/rebase/index.js';
import { MERGE_MSG, REBASE_HEAD } from '../../../domain/refs/state-files.js';
import type { Context } from '../../../ports/context.js';
import { readEscapedText, writeEscapedText } from '../../primitives/internal/escaped-text-file.js';
import { readEscapedUtf8 } from '../../primitives/internal/fs-probes.js';
import { deleteRootRef, readRootRef, writeRootRef } from '../../primitives/internal/root-ref.js';
import { resolveOidPrefix } from '../../primitives/resolve-oid-prefix.js';
import { readOptionalOidFile } from './oid-file.js';

/** A todo/done line with its oid resolved to a full ObjectId. */
export type ResolvedRebaseTodoEntry =
  | {
      readonly action: RebaseTodoAction;
      readonly oid: ObjectId;
      readonly subject?: string;
      readonly fixupMessage?: FixupMessage;
      readonly text?: string;
    }
  | {
      readonly action: 'merge';
      readonly oid: ObjectId;
      readonly labels: ReadonlyArray<string>;
      readonly subject: string;
    }
  | RebaseLabelLine
  | RebaseResetLine;

/** One melded member of an in-flight squash/fixup group (`current-fixups`). */
export interface CurrentFixup {
  readonly action: 'squash' | 'fixup';
  readonly oid: ObjectId;
}

/** What git does with a pick that turns out empty: `drop` it (the flat default), `keep` it as an empty commit, or `stop` on it. */
export type RedundantCommitPolicy = 'drop' | 'keep' | 'stop';

/** The todo `git-rebase-todo.backup` holds: git's generated pick list, whatever the editor did. */
export interface RebaseTodoBackup {
  readonly header: RebaseBackupHeader;
  readonly todo: ReadonlyArray<RebaseTodoLine>;
}

/** Everything `writeRebaseStop` persists for one conflict stop. */
export interface RebaseStop {
  readonly headName: string;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  /** Completed instructions, including the stopped one (last). */
  readonly done: ReadonlyArray<RebaseTodoLine>;
  /** Instructions still to apply (the live `git-rebase-todo`). */
  readonly remaining: ReadonlyArray<RebaseTodoLine>;
  readonly stoppedSha: ObjectId;
  readonly stoppedAuthor: AuthorIdentity;
  /** Absent where git dies before writing it: a previous stop's file goes. */
  readonly message?: string;
  /** `old new` oid pairs for the picks that committed cleanly before the stop. */
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
  readonly patch: string;
  /** Content of `git-rebase-todo.backup`. Set at the first stop of a fresh run only — git
   *  writes the backup once, from the generated todo, and never rewrites it, so a resume
   *  omits it and leaves the existing file untouched. */
  readonly backup?: RebaseTodoBackup;
  /** Set on the initial stop only, like the backup: git writes the policy file once, at
   *  the start, and reads it back on `continue`; unset leaves the file as it is. */
  readonly redundantCommits?: RedundantCommitPolicy;
  /** The commit being amended — set on an `edit` stop (and a squash/fixup meld).
   *  Its presence is the marker that distinguishes an `edit` stop (clean index)
   *  from a conflict stop on `continue`. */
  readonly amend?: ObjectId;
  /** In-flight squash/fixup group members (`current-fixups`), in meld order. */
  readonly currentFixups?: ReadonlyArray<CurrentFixup>;
  /** Original oids already folded into the running squashed commit
   *  (`rewritten-pending`) — each maps to the final oid when the group ends. */
  readonly rewrittenPending?: ReadonlyArray<ObjectId>;
  /** Backup of the running combined message (`message-squash`). */
  readonly messageSquash?: string;
  /** The group base's message while every melded member is a plain fixup (`message-fixup`). */
  readonly messageFixup?: string;
  /** The message a conflict stop leaves in `MERGE_MSG` for the resolving commit. */
  readonly mergeMsg?: string;
}

/** The group files an open squash/fixup meld leaves behind a stop. */
export interface MeldMarkers {
  /** In-flight squash/fixup group members (`current-fixups`), in meld order. */
  readonly currentFixups?: ReadonlyArray<CurrentFixup>;
  /** Original oids already folded into the running squashed commit (`rewritten-pending`). */
  readonly rewrittenPending?: ReadonlyArray<ObjectId>;
  /** Backup of the running combined message (`message-squash`). */
  readonly messageSquash?: string;
  /** The group base's message while every melded member is a plain fixup (`message-fixup`). */
  readonly messageFixup?: string;
}

/**
 * What git leaves when a pick is refused before it runs (a dirty index or an untracked
 * occupant): the pick sits in both `done` and the live todo, so a `continue` retries it.
 * No commit was attempted, so there is no message or patch; an occupant refusal also leaves
 * the refused commit's author and the rewrites so far.
 */
export interface RescheduledPick {
  readonly headName: string;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  /** Completed instructions, including the rescheduled pick (last). */
  readonly done: ReadonlyArray<RebaseTodoLine>;
  /** The live todo, starting with the rescheduled pick. */
  readonly remaining: ReadonlyArray<RebaseTodoLine>;
  readonly pickSha: ObjectId;
  /** As on `RebaseStop`. */
  readonly backup?: RebaseTodoBackup;
  /** As on `RebaseStop`: set by a start only. */
  readonly redundantCommits?: RedundantCommitPolicy;
  /** The refused commit's author (`author-script`); unset removes the file. */
  readonly stoppedAuthor?: AuthorIdentity;
  /** `old new` pairs for the lines that committed before the refusal (`rewritten-list`). */
  readonly rewritten?: ReadonlyArray<readonly [ObjectId, ObjectId]>;
  /** The open meld group's files, when the refused line is a squash/fixup member. */
  readonly meld?: MeldMarkers;
}

/** A `reset` step refused before it ran: the line is rescheduled, and no commit is named. */
export interface RescheduledLine {
  readonly headName: string;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  /** Completed instructions, including the rescheduled line (last). */
  readonly done: ReadonlyArray<RebaseTodoLine>;
  /** The live todo, starting with the rescheduled line. */
  readonly remaining: ReadonlyArray<RebaseTodoLine>;
  /** As on `RebaseStop`. */
  readonly backup?: RebaseTodoBackup;
  /** As on `RebaseStop`: set by a start only. */
  readonly redundantCommits?: RedundantCommitPolicy;
  /** `old new` pairs for the lines that committed before the refusal (`rewritten-list`). */
  readonly rewritten?: ReadonlyArray<readonly [ObjectId, ObjectId]>;
}

/** The part of the state every rebase stop carries, whatever stopped it. */
export interface RebaseProgress {
  readonly headName: string;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  readonly done: ReadonlyArray<ResolvedRebaseTodoEntry>;
  readonly remaining: ReadonlyArray<ResolvedRebaseTodoEntry>;
  readonly stoppedSha: ObjectId | undefined;
  /** True when the stop is a refused pick (no `message`): `continue` retries it. */
  readonly rescheduled: boolean;
  /** True when git died over the patch of a fast-forwarded commit: it left no `message` either, but
   *  the commit was picked. */
  readonly patchRefused: boolean;
  /** The `done` file exists, so a line has run; a rebase whose todo parser died has none. */
  readonly started: boolean;
}

/** The aggregated read used by `continue` / `skip` / `abort`. */
export interface RebaseState {
  readonly headName: string;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  readonly done: ReadonlyArray<ResolvedRebaseTodoEntry>;
  readonly remaining: ReadonlyArray<ResolvedRebaseTodoEntry>;
  readonly stoppedSha: ObjectId | undefined;
  readonly author: AuthorIdentity;
  readonly message: string;
  /** The `amend` marker (edit stop / squash meld), or `undefined` for a plain
   *  conflict stop — the signal `continue` reads to choose amend-or-skip. */
  readonly amend?: ObjectId;
  /** In-flight squash/fixup group members, or `undefined` when not mid-group. */
  readonly currentFixups?: ReadonlyArray<CurrentFixup>;
  /** Original oids already folded into the running squashed commit. */
  readonly rewrittenPending?: ReadonlyArray<ObjectId>;
}

const dir = (ctx: Context): string => `${ctx.layout.gitDir}/rebase-merge`;
const file = (ctx: Context, name: string): string => `${dir(ctx)}/${name}`;
const REBASE_HEAD_REF = REBASE_HEAD as RefName;
const REDUNDANT_COMMITS_FILE = 'drop_redundant_commits';
const KEPT_COMMITS_FILE = 'keep_redundant_commits';
const mergeMsgPath = (ctx: Context): string => `${ctx.layout.gitDir}/${MERGE_MSG}`;

/**
 * Serialise rewritten `[old, new]` pairs to git's `<old> SP <new> LF` lines —
 * the exact byte format of both the `.git/rebase-merge/rewritten-list` file and
 * the stdin canonical git feeds the `post-rewrite` hook.
 */
export const serializeRewritten = (pairs: ReadonlyArray<readonly [ObjectId, ObjectId]>): string =>
  pairs.map(([oldId, newId]) => `${oldId} ${newId}\n`).join('');

/** git lists every label ref it created so the run's end, or an abort, deletes them. */
const writeRefsToDelete = async (
  ctx: Context,
  done: ReadonlyArray<RebaseTodoLine>,
): Promise<void> => {
  const labels = done.filter((line) => line.action === 'label');
  if (labels.length === 0) return;
  await writeEscapedText(
    ctx,
    file(ctx, 'refs-to-delete'),
    labels.map((l) => `refs/rewritten/${l.label}\n`).join(''),
  );
};

/** The live todo as the file being replaced held it: git copies what it has not consumed on as read. */
const readLiveTodoText = async (ctx: Context): Promise<string> => {
  const name = file(ctx, 'git-rebase-todo');
  return (await ctx.fs.exists(name)) ? readEscapedText(ctx, name) : '';
};

export const writeRebaseStop = async (ctx: Context, stop: RebaseStop): Promise<void> => {
  const fullTodo = [...stop.done, ...stop.remaining];
  const write = (name: string, body: string): Promise<void> =>
    writeEscapedText(ctx, file(ctx, name), body);
  await write('head-name', `${stop.headName}\n`);
  await write('onto', `${stop.onto}\n`);
  await write('orig-head', `${stop.origHead}\n`);
  const previous = await readLiveTodoText(ctx);
  const remaining = serializeRebaseTodo(stop.remaining);
  await write('git-rebase-todo', withTodoTail(remaining, previous));
  if (stop.backup !== undefined) {
    await write('git-rebase-todo.backup', rebaseTodoBackup(stop.backup.todo, stop.backup.header));
  }
  await write('done', withConsumedTodo(serializeRebaseTodo(stop.done), remaining, previous));
  await writeOrRemove(ctx, 'message', stop.message);
  await write('author-script', serializeAuthorScript(stop.stoppedAuthor));
  await write('end', `${fullTodo.length}\n`);
  await write('msgnum', `${stop.done.length}\n`);
  await write('interactive', '');
  if (stop.rewritten.length > 0) {
    await write('rewritten-list', serializeRewritten(stop.rewritten));
  }
  await write('patch', stop.patch);
  if (stop.redundantCommits === 'drop') await write(REDUNDANT_COMMITS_FILE, '');
  await write('no-reschedule-failed-exec', '');
  await write('stopped-sha', `${stop.stoppedSha}\n`);
  await writeRefsToDelete(ctx, stop.done);
  await writeStopMarkers(ctx, stop);
  if (stop.messageSquash !== undefined) await write('message-squash', stop.messageSquash);
  if (stop.mergeMsg !== undefined) {
    await writeEscapedText(ctx, mergeMsgPath(ctx), stop.mergeMsg);
  }
  await writeRootRef(ctx, REBASE_HEAD_REF, stop.stoppedSha);
};

/** Files a conflict or `edit` stop writes and a refused line must not inherit. */
const STALE_STOP_FILES = ['message', 'patch', 'stopped-sha'] as const;

/** A resumed line's `text` opens with the comments before it; git writes back only the line itself. */
const ownLineOf = (line: RebaseTodoLine): RebaseTodoLine =>
  line.text === undefined
    ? line
    : { ...line, text: line.text.slice(line.text.lastIndexOf('\n') + 1) };

const writeRescheduled = async (ctx: Context, stop: RescheduledLine): Promise<void> => {
  const fullTodo = [...stop.done.slice(0, -1), ...stop.remaining];
  const write = (name: string, body: string): Promise<void> =>
    writeEscapedText(ctx, file(ctx, name), body);
  await write('head-name', `${stop.headName}\n`);
  await write('onto', `${stop.onto}\n`);
  await write('orig-head', `${stop.origHead}\n`);
  const previous = await readLiveTodoText(ctx);
  // git consumed the comments and blank lines before the rescheduled line when it reached it.
  const unconsumed = stop.remaining.map((line, index) => (index === 0 ? ownLineOf(line) : line));
  const live = serializeRebaseTodo(unconsumed).replace(/^\n/, '');
  await write('git-rebase-todo', withTodoTail(live, previous));
  if (stop.backup !== undefined) {
    await write('git-rebase-todo.backup', rebaseTodoBackup(stop.backup.todo, stop.backup.header));
  }
  // The rescheduled line stays in the todo, so what follows it is what git has left to read.
  const afterRescheduled = serializeRebaseTodo(stop.remaining.slice(1));
  await write('done', withConsumedTodo(serializeRebaseTodo(stop.done), afterRescheduled, previous));
  await write('end', `${fullTodo.length}\n`);
  await write('msgnum', `${stop.done.length}\n`);
  await write('interactive', '');
  if (stop.redundantCommits === 'drop') await write(REDUNDANT_COMMITS_FILE, '');
  await write('no-reschedule-failed-exec', '');
  await writeRefsToDelete(ctx, stop.done);
};

/** Persist git's state for a pick refused before it ran, exactly the files git leaves. */
export const writeRescheduledPick = async (ctx: Context, stop: RescheduledPick): Promise<void> => {
  await writeRescheduled(ctx, stop);
  await writeRefusedLineFiles(ctx, stop);
  await writeRootRef(ctx, REBASE_HEAD_REF, stop.pickSha);
};

const writeRewrittenList = async (
  ctx: Context,
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]> | undefined,
): Promise<void> => {
  if (rewritten === undefined || rewritten.length === 0) return;
  await ctx.fs.writeUtf8(file(ctx, 'rewritten-list'), serializeRewritten(rewritten));
};

/** The files only a refused commit line leaves, and the ones a previous stop must not leave behind. */
const writeRefusedLineFiles = async (ctx: Context, stop: RescheduledPick): Promise<void> => {
  await writeOrRemove(
    ctx,
    'author-script',
    stop.stoppedAuthor === undefined ? undefined : serializeAuthorScript(stop.stoppedAuthor),
  );
  await writeRewrittenList(ctx, stop.rewritten);
  await writeStopMarkers(ctx, stop.meld ?? {});
  if (stop.meld?.messageSquash !== undefined) {
    await writeEscapedText(ctx, file(ctx, 'message-squash'), stop.meld.messageSquash);
  }
  for (const stale of STALE_STOP_FILES) await writeOrRemove(ctx, stale, undefined);
};

/** What git has written once it started the rebase and before it checks `onto` out: the todo not yet replayed, nothing run. */
export interface RebaseBegun {
  readonly headName: string;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  /** The leading picks git folded into the start, absent when none folded. */
  readonly done?: ReadonlyArray<RebaseTodoLine>;
  readonly todo: ReadonlyArray<RebaseTodoLine>;
  readonly backup: RebaseTodoBackup;
  readonly redundantCommits?: RedundantCommitPolicy;
}

export const writeRebaseBegun = async (ctx: Context, state: RebaseBegun): Promise<void> => {
  const write = (name: string, body: string): Promise<void> =>
    writeEscapedText(ctx, file(ctx, name), body);
  await write('head-name', `${state.headName}\n`);
  await write('onto', `${state.onto}\n`);
  await write('orig-head', `${state.origHead}\n`);
  await write('git-rebase-todo', serializeRebaseTodo(state.todo));
  await write('git-rebase-todo.backup', rebaseTodoBackup(state.backup.todo, state.backup.header));
  if (state.done !== undefined) await write('done', serializeRebaseTodo(state.done));
  await write('interactive', '');
  if (state.redundantCommits === 'drop') await write(REDUNDANT_COMMITS_FILE, '');
  await write('no-reschedule-failed-exec', '');
};

/** Persist git's state for a `reset` step refused before it ran: no `REBASE_HEAD`, it names no commit. */
export const writeRescheduledLine = async (ctx: Context, stop: RescheduledLine): Promise<void> => {
  await writeRescheduled(ctx, stop);
  await deleteRootRef(ctx, REBASE_HEAD_REF);
  await writeRewrittenList(ctx, stop.rewritten);
  for (const stale of [...STALE_STOP_FILES, 'author-script']) {
    await writeOrRemove(ctx, stale, undefined);
  }
};

/** git unlinks `amend` before every step and drops `current-fixups` /
 *  `rewritten-pending` once their group ends, so a stop leaves exactly the
 *  markers it carries — a stale one would steer the next `continue`. */
const writeStopMarkers = async (
  ctx: Context,
  stop: MeldMarkers & { readonly amend?: ObjectId },
): Promise<void> => {
  await writeOrRemove(ctx, 'amend', stop.amend === undefined ? undefined : `${stop.amend}\n`);
  await writeOrRemove(ctx, 'message-fixup', stop.messageFixup);
  await writeOrRemove(ctx, 'current-fixups', serialisedFixups(stop.currentFixups));
  await writeOrRemove(
    ctx,
    'rewritten-pending',
    stop.rewrittenPending?.map((oid) => `${oid}\n`).join(''),
  );
};

const serialisedFixups = (fixups: ReadonlyArray<CurrentFixup> | undefined): string | undefined =>
  fixups?.map((f) => `${f.action} ${f.oid}`).join('\n');

/** The group members that remain once a skipped one left; git rewrites the file before it commits. */
export const writeCurrentFixups = (
  ctx: Context,
  fixups: ReadonlyArray<CurrentFixup>,
): Promise<void> => writeOrRemove(ctx, 'current-fixups', serialisedFixups(fixups));

const writeOrRemove = async (
  ctx: Context,
  name: string,
  body: string | undefined,
): Promise<void> => {
  if (body !== undefined) return writeEscapedText(ctx, file(ctx, name), body);
  if (await ctx.fs.exists(file(ctx, name))) await ctx.fs.rm(file(ctx, name));
};

export const readRebaseHead = (ctx: Context): Promise<ObjectId | undefined> =>
  readRootRef(ctx, REBASE_HEAD_REF);

/** git reads `--empty=keep` / `--empty=drop` back from the file the start wrote, keep first as git's
 *  `allow_empty` does; neither file means stop. */
export const readRedundantCommitPolicy = async (ctx: Context): Promise<RedundantCommitPolicy> => {
  if (await ctx.fs.exists(file(ctx, KEPT_COMMITS_FILE))) return 'keep';
  return (await ctx.fs.exists(file(ctx, REDUNDANT_COMMITS_FILE))) ? 'drop' : 'stop';
};

export const rebaseInProgress = (ctx: Context): Promise<boolean> => ctx.fs.exists(dir(ctx));

/** Resolve each parsed todo entry's (possibly abbreviated) oid to a full ObjectId. */
const resolveEntry = async (
  ctx: Context,
  entry: RebaseTodoLine,
): Promise<ResolvedRebaseTodoEntry> => {
  if (entry.action === 'label' || entry.action === 'reset') return entry;
  if (entry.action === 'unsupported') throw invalidSequencerTodo(entry.command);
  const oid = await resolveOidPrefix(ctx, entry.oid);
  if (oid === undefined) throw invalidSequencerTodo(`cannot resolve commit ${entry.oid}`);
  if (entry.action === 'merge') return { ...entry, oid };
  const text = sourceTextOf(entry, oid);
  return { ...entry, oid, ...(text === undefined ? {} : { text }) };
};

const resolveEntries = async (
  ctx: Context,
  entries: ReadonlyArray<RebaseTodoLine>,
): Promise<ReadonlyArray<ResolvedRebaseTodoEntry>> => {
  const resolved: ResolvedRebaseTodoEntry[] = [];
  for (const entry of entries) resolved.push(await resolveEntry(ctx, entry));
  return resolved;
};

export const readRebaseProgress = async (ctx: Context): Promise<RebaseProgress | undefined> => {
  if (!(await rebaseInProgress(ctx))) return undefined;
  const headName = (await readEscapedUtf8(ctx.fs, file(ctx, 'head-name'))).trimEnd();
  const onto = (await readOptionalOidFile(ctx, file(ctx, 'onto'))) as ObjectId;
  const origHead = (await readOptionalOidFile(ctx, file(ctx, 'orig-head'))) as ObjectId;
  const started = await ctx.fs.exists(file(ctx, 'done'));
  const rescheduled = !(await ctx.fs.exists(file(ctx, 'message')));
  return {
    headName,
    onto,
    origHead,
    ...(started ? await readTodoSides(ctx) : { done: [], remaining: [] }),
    stoppedSha: await readRebaseHead(ctx),
    rescheduled,
    patchRefused: rescheduled && (await ctx.fs.exists(file(ctx, 'stopped-sha'))),
    started,
  };
};

const readTodoSides = async (
  ctx: Context,
): Promise<{
  readonly done: ReadonlyArray<ResolvedRebaseTodoEntry>;
  readonly remaining: ReadonlyArray<ResolvedRebaseTodoEntry>;
}> => ({
  done: await resolveEntries(ctx, parseRebaseTodo(await readEscapedText(ctx, file(ctx, 'done')))),
  remaining: await resolveEntries(ctx, await readLiveTodo(ctx)),
});

/** The live todo as written, its lines unresolved: a not-started rebase may name no commit. */
export const readLiveTodo = async (ctx: Context): Promise<ReadonlyArray<RebaseTodoLine>> =>
  (await readLiveTodoLines(ctx)).map(({ line }) => line);

/** The live todo's lines, each with its line in the file: git numbers a parser fault by it. */
export const readLiveTodoLines = async (ctx: Context): Promise<ReadonlyArray<SourcedTodoLine>> =>
  parseRebaseTodoLines(await readEscapedText(ctx, file(ctx, 'git-rebase-todo')));

/** git counts a comment or a blank line as a todo item: only a file of no byte holds no line. */
export const liveTodoHoldsNoLine = async (ctx: Context): Promise<boolean> =>
  (await ctx.fs.readUtf8(file(ctx, 'git-rebase-todo'))) === '';

export const readRebaseState = async (ctx: Context): Promise<RebaseState | undefined> => {
  const progress = await readRebaseProgress(ctx);
  if (progress === undefined) return undefined;
  const { headName, onto, origHead, done, remaining, stoppedSha } = progress;
  const author = parseAuthorScript(await readEscapedText(ctx, file(ctx, 'author-script')));
  const message = await readEscapedText(ctx, file(ctx, 'message'));
  const amend = await readOptionalOidFile(ctx, file(ctx, 'amend'));
  const currentFixups = await readCurrentFixups(ctx);
  const rewrittenPending = await readRewrittenPending(ctx);
  return {
    headName,
    onto,
    origHead,
    done,
    remaining,
    stoppedSha,
    author,
    message,
    ...(amend !== undefined ? { amend } : {}),
    ...(currentFixups !== undefined ? { currentFixups } : {}),
    ...(rewrittenPending !== undefined ? { rewrittenPending } : {}),
  };
};

/** Parse `current-fixups` (`<verb> <oid>` lines), or `undefined` when absent. */
export const readCurrentFixups = async (
  ctx: Context,
): Promise<ReadonlyArray<CurrentFixup> | undefined> => {
  const path = file(ctx, 'current-fixups');
  if (!(await ctx.fs.exists(path))) return undefined;
  const fixups: CurrentFixup[] = [];
  for (const line of (await ctx.fs.readUtf8(path)).split('\n')) {
    const [action, oid] = line.split(' ');
    if ((action === 'squash' || action === 'fixup') && oid !== undefined) {
      fixups.push({ action, oid: oid as ObjectId });
    }
  }
  return fixups;
};

/** Parse `rewritten-pending` (`<oid>` lines), or `undefined` when absent. */
export const readRewrittenPending = async (
  ctx: Context,
): Promise<ReadonlyArray<ObjectId> | undefined> => {
  const path = file(ctx, 'rewritten-pending');
  if (!(await ctx.fs.exists(path))) return undefined;
  const oids: ObjectId[] = [];
  for (const line of (await ctx.fs.readUtf8(path)).split('\n')) {
    if (line !== '') oids.push(line as ObjectId);
  }
  return oids;
};

/** The group template `message-squash` holds, or `undefined` when absent. */
export const readMessageSquash = async (ctx: Context): Promise<string | undefined> => {
  const path = file(ctx, 'message-squash');
  return (await ctx.fs.exists(path)) ? readEscapedText(ctx, path) : undefined;
};

/** Read the accumulated `rewritten-list` old→new pairs (for carry-forward across
 *  a `continue`/`skip` re-stop). Empty when absent. */
export const readRewrittenList = async (
  ctx: Context,
): Promise<ReadonlyArray<readonly [ObjectId, ObjectId]>> => {
  const path = file(ctx, 'rewritten-list');
  if (!(await ctx.fs.exists(path))) return [];
  const pairs: Array<readonly [ObjectId, ObjectId]> = [];
  for (const line of (await ctx.fs.readUtf8(path)).split('\n')) {
    const [oldId, newId] = line.split(' ');
    if (oldId !== undefined && newId !== undefined) {
      pairs.push([oldId as ObjectId, newId as ObjectId]);
    }
  }
  return pairs;
};

const FIXUP_GROUP_FILES = ['message-fixup', 'message-squash', 'current-fixups'] as const;

/** git's `commit_staged_changes` over a fixup/squash group the caller finished
 *  by hand: the group's messages and member list no longer apply. */
export const dropFixupGroup = async (ctx: Context): Promise<void> => {
  for (const name of FIXUP_GROUP_FILES) {
    if (await ctx.fs.exists(file(ctx, name))) await ctx.fs.rm(file(ctx, name));
  }
};

/** `rebase-merge/autostash`: the stash a `--autostash` rebase re-applies as it ends. */
export const writeAutostash = (ctx: Context, stash: ObjectId): Promise<void> =>
  ctx.fs.writeUtf8(file(ctx, 'autostash'), `${stash}\n`);

export const readAutostash = (ctx: Context): Promise<ObjectId | undefined> =>
  readOptionalOidFile(ctx, file(ctx, 'autostash'));

/** Remove the whole `.git/rebase-merge/` dir; `REBASE_HEAD` stays, as in git. Idempotent. */
export const clearRebaseState = async (ctx: Context): Promise<void> => {
  if (await ctx.fs.exists(dir(ctx))) await ctx.fs.rmRecursive(dir(ctx));
};

/** git writes `REBASE_HEAD` when a squash group's final commit goes through its message editor. */
export const writeRebaseHead = (ctx: Context, commit: ObjectId): Promise<void> =>
  writeRootRef(ctx, REBASE_HEAD_REF, commit);

/** git unlinks `REBASE_HEAD` as each todo line starts and on abort, never at the finish. */
export const deleteRebaseHead = (ctx: Context): Promise<void> =>
  deleteRootRef(ctx, REBASE_HEAD_REF);
