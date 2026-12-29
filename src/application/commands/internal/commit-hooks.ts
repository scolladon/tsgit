import { emptyCommitMessage } from '../../../domain/commands/error.js';
import { TsgitError } from '../../../domain/error.js';
import { carriedCacheTreeOf } from '../../../domain/git-index/cache-tree-update.js';
import type { ObjectId } from '../../../domain/objects/index.js';
import { aboveCutLine } from '../../../domain/pretty/trailers.js';
import type { SequencerCleanup } from '../../../domain/sequencer/index.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { readEscapedText, writeEscapedText } from '../../primitives/internal/escaped-text-file.js';
import { updateCacheTree } from '../../primitives/internal/update-cache-tree.js';
import { readIndex } from '../../primitives/read-index.js';
import { hookExists, runBlockingHook, runHook } from '../../primitives/run-hook.js';
import { sanitizeMessage, stripComments } from './commit-message.js';
import { rejectUnmergedIndex } from './unmerged-index.js';

/** Fire the `pre-commit` hook unless verification is disabled (`--no-verify`); true iff a hook ran. */
export const runPreCommitHook = async (ctx: Context, noVerify: boolean): Promise<boolean> => {
  if (noVerify) return false;
  return (await runBlockingHook(ctx, 'pre-commit')) === 'ran';
};

/** git's `prepare-commit-msg` message source (the hook's 2nd argument): `message`
 *  (a supplied message), `squash` (a `SQUASH_MSG` draft), `merge` (a `MERGE_MSG` draft
 *  or a merge resolution), `commit` (an amend reusing a commit, which also passes `HEAD`
 *  as the 3rd argument), `cherry-pick` (git's `commit CHERRY_PICK_HEAD` for a cherry-pick
 *  resolution with no draft) or `none` (no draft: git passes the message path alone). */
export type PrepareCommitMsgSource =
  'message' | 'merge' | 'squash' | 'commit' | 'cherry-pick' | 'none';

const SOURCE_ARGS: Readonly<Record<PrepareCommitMsgSource, readonly string[]>> = {
  message: ['message'],
  merge: ['merge'],
  squash: ['squash'],
  commit: ['commit', 'HEAD'],
  'cherry-pick': ['commit', 'CHERRY_PICK_HEAD'],
  none: [],
};

type MessageFile = 'COMMIT_EDITMSG' | 'MERGE_MSG';

interface CommitMessageHookOptions {
  readonly noVerify: boolean;
  readonly allowEmptyMessage: boolean;
  readonly source: PrepareCommitMsgSource;
  /** The message file the hooks see; defaults to `COMMIT_EDITMSG`. */
  readonly file?: MessageFile;
  /** Text written over the file after `prepare-commit-msg` — git's editor step. */
  readonly edited?: string;
  /** How the text the hooks leave is cleaned, as `editorCleanup` does; `whitespace` by default. */
  readonly cleanup?: SequencerCleanup;
  /** The comment string that opens the cut line of `scissors`; `#` by default. */
  readonly comment?: string | undefined;
}

const messageArgs = (path: string, source: PrepareCommitMsgSource): readonly string[] => [
  path,
  ...SOURCE_ARGS[source],
];

const cleaned = (text: string, options: CommitMessageHookOptions): string => {
  const message = editorCleanup(options.cleanup ?? 'whitespace', options.comment)(text);
  return options.allowEmptyMessage ? message : nonEmptyMessage(message);
};

const nonEmptyMessage = (message: string): string => {
  if (message === '') throw emptyCommitMessage();
  return message;
};

/**
 * Round-trip the commit message through the `prepare-commit-msg` and
 * `commit-msg` hooks, in git's order: write it to the message file
 * (`.git/COMMIT_EDITMSG` unless `file` says otherwise), run
 * `prepare-commit-msg` (with the path and message source), write the `edited`
 * text over the file when given, then — unless verification is disabled —
 * `commit-msg`, then re-read the (possibly rewritten) file and clean it up.
 *
 * `prepare-commit-msg` runs even when `noVerify` is set: git's `--no-verify`
 * bypasses only `pre-commit` and `commit-msg`. With no hook runner wired no
 * file is written: the message comes back unchanged, or as the `edited` text
 * when one is given, cleaned only when a `cleanup` is named.
 */
export const applyCommitMessageHooks = async (
  ctx: Context,
  message: string,
  options: CommitMessageHookOptions,
): Promise<string> => {
  if (ctx.hooks === undefined) return noRunnerMessage(message, options);
  const messagePath = `${ctx.layout.gitDir}/${options.file ?? 'COMMIT_EDITMSG'}`;
  await writeEscapedText(ctx, messagePath, message);
  await runHook(ctx, 'prepare-commit-msg', { args: messageArgs(messagePath, options.source) });
  if (options.edited !== undefined) await writeEscapedText(ctx, messagePath, options.edited);
  if (!options.noVerify) {
    await runHook(ctx, 'commit-msg', { args: [messagePath] });
  }
  return cleaned(await readEscapedText(ctx, messagePath), options);
};

const SEQUENCER_MESSAGE_SOURCE: PrepareCommitMsgSource = 'message';

const PREPARE_COMMIT_MSG = 'prepare-commit-msg';

const writeEditMsg = async (ctx: Context, message: string): Promise<string> => {
  const messagePath = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;
  await writeEscapedText(ctx, messagePath, message);
  return messagePath;
};

/** COMMIT_EDITMSG holding `message`, handed to `prepare-commit-msg` as git's sequencer does. */
const hookedEditMsg = async (ctx: Context, message: string): Promise<string> => {
  const messagePath = await writeEditMsg(ctx, message);
  await runHook(ctx, PREPARE_COMMIT_MSG, {
    args: messageArgs(messagePath, SEQUENCER_MESSAGE_SOURCE),
  });
  return messagePath;
};

/**
 * git's pick commit: COMMIT_EDITMSG is written only when `prepare-commit-msg` exists; the
 * hook's text comes back uncleaned and an empty result is never refused.
 */
export const applyPickMessageHook = async (ctx: Context, message: string): Promise<string> => {
  if (!(await hookExists(ctx, PREPARE_COMMIT_MSG))) return message;
  return readEscapedText(ctx, await hookedEditMsg(ctx, message));
};

/**
 * git's editor commit (the two-parent `merge -C`, the last squash): COMMIT_EDITMSG is always
 * written, then `prepare-commit-msg` runs when it exists. An `edited` text is git's editor
 * step: it replaces whatever the hook left.
 */
export const applyEditorMessageHook = async (
  ctx: Context,
  message: string,
  edited?: string,
): Promise<string> => {
  const hooked = await hookExists(ctx, PREPARE_COMMIT_MSG);
  const messagePath = hooked ? await hookedEditMsg(ctx, message) : await writeEditMsg(ctx, message);
  if (edited === undefined) return readEscapedText(ctx, messagePath);
  await writeEscapedText(ctx, messagePath, edited);
  return edited;
};

/** The mode `commit.cleanup` asks the sequencer for. */
export const configuredCleanup = async (ctx: Context): Promise<SequencerCleanup | undefined> =>
  (await readConfig(ctx)).commit?.cleanup;

/** The sequence's stored mode, else `commit.cleanup`. */
export const sequenceCleanup = async (
  ctx: Context,
  stored: { readonly cleanup?: SequencerCleanup | undefined },
): Promise<SequencerCleanup | undefined> => stored.cleanup ?? (await configuredCleanup(ctx));

/**
 * git's `commit.cleanup` as the sequencer applies it to a hook-edited message:
 * `strip` drops the lines that open with the comment string (`#` by default) then
 * strips whitespace, `whitespace` and `scissors` stripspace only, and `verbatim` or no mode
 * leaves it as it is.
 */
export const sequencerCleanup = (
  mode: SequencerCleanup | undefined,
  comment?: string,
): ((message: string) => string) => {
  if (mode === 'strip') {
    return (message) => sanitizeMessage(stripComments(message, comment), { allowEmpty: true });
  }
  if (mode === 'whitespace' || mode === 'scissors') {
    return (message) => sanitizeMessage(message, { allowEmpty: true });
  }
  return (message) => message;
};

/** `message` under `mode`, where the comment string is the one the config names. */
export const cleanSequencerMessage = async (
  ctx: Context,
  mode: SequencerCleanup | undefined,
  message: string,
): Promise<string> => sequencerCleanup(mode, (await readConfig(ctx)).core?.commentString)(message);

/**
 * `git commit`'s cleanup of the text an editor left, which differs from the sequencer's own in
 * `scissors`: the text ends at the cut line. `strip` drops the `#` lines whatever the comment
 * string, for the lines of a group's template open with `#`.
 */
const editorCleanup = (mode: SequencerCleanup, comment?: string): ((text: string) => string) =>
  mode === 'scissors'
    ? (text) => sequencerCleanup(mode)(aboveCutLine(text, comment))
    : sequencerCleanup(mode);

/** How `git commit` cleans what an editor left: by `commit.cleanup`, `strip` when it is unset. */
export interface EditorCleaning {
  readonly cleanup: SequencerCleanup;
  readonly comment?: string | undefined;
}

export const configuredEditorCleaning = async (ctx: Context): Promise<EditorCleaning> => {
  const { commit, core } = await readConfig(ctx);
  return { cleanup: commit?.cleanup ?? 'strip', comment: core?.commentString };
};

/** `text` as `git commit` records it once an editor left it; an empty result is refused. */
export const cleanEditorMessage = async (ctx: Context, text: string): Promise<string> => {
  const { cleanup, comment } = await configuredEditorCleaning(ctx);
  return nonEmptyMessage(editorCleanup(cleanup, comment)(text));
};

const noRunnerMessage = (message: string, options: CommitMessageHookOptions): string => {
  const text = options.edited ?? message;
  return options.cleanup === undefined ? text : cleaned(text, options);
};

/** The tree of the index a pre-commit hook left behind; in memory only, as git's post-hook cache_tree_update. */
export const indexTreeAfterHook = async (ctx: Context): Promise<ObjectId> => {
  const index = await readIndex(ctx);
  rejectUnmergedIndex(index.entries);
  const carried = carriedCacheTreeOf(index.extensions, ctx.hashConfig.digestLength);
  return (await updateCacheTree(ctx, index.entries, carried, 'write')).rootTree;
};

/** The refusals git stops a sequencer on: a hook that exits non-zero, or one that empties the message. */
const HOOK_REFUSAL_CODES: ReadonlySet<string> = new Set(['HOOK_FAILED', 'EMPTY_COMMIT_MESSAGE']);

/** What a hook-run step ended with: its value, or the refusal to persist a stop for before throwing it. */
export type HookRun<T> =
  | { readonly kind: 'done'; readonly value: T }
  | { readonly kind: 'refused'; readonly error: TsgitError };

/** Run `run`; the hook refusal it raises is returned so the caller can persist its stop first,
 *  any other failure propagates. */
export const hookRefusal = async <T>(run: () => Promise<T>): Promise<HookRun<T>> => {
  try {
    return { kind: 'done', value: await run() };
  } catch (err) {
    if (err instanceof TsgitError && HOOK_REFUSAL_CODES.has(err.data.code)) {
      return { kind: 'refused', error: err };
    }
    throw err;
  }
};
