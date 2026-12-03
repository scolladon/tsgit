/**
 * Builders for git's reflog message lines. Each returns the exact bytes git writes,
 * concentrating the canonical format of every reflog entry in one place so a
 * faithfulness fix is a single-function edit instead of a grep across commands. Pure —
 * no side effects, no I/O.
 */

/** `commit (initial): <subject>` — the root commit's reflog. */
export const commitInitialReflog = (subject: string): string => `commit (initial): ${subject}`;

/** `commit (merge): <subject>` — a merge commit's reflog. */
export const commitMergeReflog = (subject: string): string => `commit (merge): ${subject}`;

/** `commit (cherry-pick): <subject>` — the commit produced by a cherry-pick. */
export const commitCherryPickReflog = (subject: string): string =>
  `commit (cherry-pick): ${subject}`;

/** `commit (rebase): <subject>` — the commit made at a rebase pick stop. */
export const commitRebaseReflog = (subject: string): string => `commit (rebase): ${subject}`;

/** `commit: <subject>` — an ordinary commit's reflog. */
export const commitReflog = (subject: string): string => `commit: ${subject}`;

/** `branch: Created from <start-point>`. */
export const branchCreatedFrom = (startPoint: string): string =>
  `branch: Created from ${startPoint}`;

/** `branch: Reset to <start-point>` — what a forced branch write logs when the
 *  name already resolves. A name nothing resolves under still reads
 *  `Created from`: git types the message off `ref_exists`, not off the force
 *  flag, so a dangling symbolic ref at the name reads as a creation. */
export const branchResetTo = (startPoint: string): string => `branch: Reset to ${startPoint}`;

/** `Branch: renamed <from> to <to>` — capitalised `Branch`, unlike every
 *  sibling `branch: …` message here; measured against git 2.55.0, both
 *  backends (`refs/files-backend.c` and `refs/reftable-backend.c` share the
 *  one literal), not a typo to "normalise" away. */
export const branchRenamed = (from: string, to: string): string =>
  `Branch: renamed ${from} to ${to}`;

/** `reset: moving to <target>` — pass `HEAD` for the symbolic-HEAD reset. */
export const resetMovingTo = (target: string): string => `reset: moving to ${target}`;

/** `clone: from <url>`. */
export const cloneFrom = (url: string): string => `clone: from ${url}`;

/** `fetch: prune` — the message `fetch --prune` deletes every stale tracking ref with. */
export const FETCH_PRUNE_REFLOG = 'fetch: prune';

/** `remote: remove` — the message `remote remove` deletes every tracking ref with. */
export const REMOTE_REMOVE_REFLOG = 'remote: remove';

/** What git's `update_local_ref` did to one ref a fetch stored. */
export type FetchReflogAction =
  | 'storing head'
  | 'storing tag'
  | 'storing ref'
  | 'fast-forward'
  | 'forced-update'
  | 'updating tag';

/** `<reflog action>: <action>` — the reflog for a ref a fetch stored, under the
 *  action its invocation names (`fetch origin`, `pull origin main`, …). */
export const fetchReflogMessage = (reflogAction: string, action: FetchReflogAction): string =>
  `${reflogAction}: ${action}`;

/** `update by push` — the reflog for a ref advanced by a push. */
export const PUSH_UPDATE = 'update by push';

/** `cherry-pick: <subject>` — a cherry-pick step's reflog on HEAD. */
export const cherryPickReflog = (subject: string): string => `cherry-pick: ${subject}`;

/** `revert: <subject>` — a revert step's reflog on HEAD. */
export const revertReflog = (subject: string): string => `revert: ${subject}`;

/** git's default `GIT_REFLOG_ACTION` for a rebase; `pull` runs its rebase under its own. */
export const REBASE_REFLOG_ACTION = 'rebase';

/** `<action> (start): checkout <onto>` — detaching HEAD onto the rebase base. */
export const rebaseStartCheckout = (onto: string, action = REBASE_REFLOG_ACTION): string =>
  `${action} (start): checkout ${onto}`;

/**
 * `rebase (<action>): <subject>` — the generic form for an interactive-rebase step whose
 * action is only known at runtime. Known-action call sites use the named builders below.
 */
export const rebaseActionReflog = (action: string, subject: string): string =>
  `rebase (${action}): ${subject}`;

/** `<action> (pick): <subject>` — a replayed pick. */
export const rebasePickReflog = (subject: string, action = REBASE_REFLOG_ACTION): string =>
  `${action} (pick): ${subject}`;

/** `rebase (edit): <subject>` — a stopped edit step. */
export const rebaseEditReflog = (subject: string): string => `rebase (edit): ${subject}`;

/** `rebase (reword): <subject>` — a reword step (recorded before and after the amend). */
export const rebaseRewordReflog = (subject: string): string => `rebase (reword): ${subject}`;

/** `rebase (continue): <subject>` — a step replayed after a conflict was resolved. */
export const rebaseContinueReflog = (subject: string): string => `rebase (continue): ${subject}`;

/** `<action> (finish): <branch> onto <onto>` — the finishing move of the branch ref. */
export const rebaseFinishOnto = (
  branch: string,
  onto: string,
  action = REBASE_REFLOG_ACTION,
): string => `${action} (finish): ${branch} onto ${onto}`;

/** `<action> (finish): returning to <branch>` — reattaching HEAD after a finished rebase. */
export const rebaseFinishReturningTo = (branch: string, action = REBASE_REFLOG_ACTION): string =>
  `${action} (finish): returning to ${branch}`;

/** `rebase (abort): returning to <target>` — reattaching HEAD after an aborted rebase. */
export const rebaseAbortReturningTo = (target: string): string =>
  `rebase (abort): returning to ${target}`;

/** `<action> (reset): '<label>'` — a `--rebase-merges` `reset` to a label. */
export const rebaseResetReflog = (label: string, action = REBASE_REFLOG_ACTION): string =>
  `${action} (reset): '${label}'`;

/** `<action> (merge): <subject>` — a merge recreated by `--rebase-merges`. */
export const rebaseMergeReflog = (subject: string, action = REBASE_REFLOG_ACTION): string =>
  `${action} (merge): ${subject}`;

/** `merge <heads>: Merge made by the 'octopus' strategy.` — an octopus recreated by `--rebase-merges`. */
export const rebaseOctopusMergeReflog = (heads: ReadonlyArray<string>): string =>
  `merge ${heads.join(' ')}: Merge made by the 'octopus' strategy.`;

/** `<action>: fast-forward` — a rebase instruction that kept its commit. */
export const rebaseFastForwardReflog = (action = REBASE_REFLOG_ACTION): string =>
  `${action}: fast-forward`;

/** `rebase: fast-forward` — a rebase that reduced to a fast-forward. */
export const REBASE_FAST_FORWARD = 'rebase: fast-forward';
