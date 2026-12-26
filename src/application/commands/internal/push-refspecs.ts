/**
 * Push refspec plan/finalize seam.
 *
 * `planPushRefspecs` runs before the remote is contacted, so refusals
 * (e.g. a detached HEAD under `push.default=current`) fire before any
 * wire exchange. `finalizePushRefspecs` runs once the remote's ref
 * advertisement — and the local `refs/heads/*` list — are known:
 * `matching` expands against both; every other plan kind is a
 * pass-through.
 */
import {
  noUpstreamConfigured,
  pushDefaultNothing,
  pushDetachedNoRefspec,
  pushMultipleUpstreams,
  pushRemoteNotUpstream,
  pushUpstreamNameMismatch,
} from '../../../domain/commands/error.js';
import { RefName } from '../../../domain/objects/object-id.js';
import type { AdvertisedRef, Advertisement } from '../../../domain/protocol/index.js';
import { HEADS_PREFIX } from '../../../domain/refs/ref-prefixes.js';
import { shortBranchName } from '../../../domain/refs/short-branch-name.js';
import type { ParsedConfig } from '../../primitives/config-read.js';
import { branchRefFromHead, type HeadState } from '../../primitives/internal/repo-state.js';
import { defaultRemoteName, resolvePushRemote } from './default-remote.js';
import { type Force, type ParsedRefspec, parseRefspec } from './refspec.js';

export type PushRefspecPlan =
  | {
      readonly kind: 'explicit';
      readonly refspecs: ReadonlyArray<ParsedRefspec>;
      /** Each refspec as written, which `match_explicit` resolves against the refs. */
      readonly written: ReadonlyArray<string>;
    }
  | {
      readonly kind: 'fixed';
      readonly refspecs: ReadonlyArray<ParsedRefspec>;
      /** The refspec git builds for the default push, matched as written. */
      readonly written: ReadonlyArray<string>;
    }
  | {
      readonly kind: 'matching';
      /** `'force'` when any written matching entry is `+:`. */
      readonly force: Force;
      /** The explicit refspecs written beside `:`, in written order; empty for `push.default=matching`. */
      readonly refspecs: ReadonlyArray<ParsedRefspec>;
      /** Each of those refspecs as written; empty for `push.default=matching`. */
      readonly written: ReadonlyArray<string>;
    };

const MATCHING_REFSPEC = ':';
const FORCED_MATCHING_REFSPEC = '+:';

const isMatchingRefspec = (written: string): boolean =>
  written === MATCHING_REFSPEC || written === FORCED_MATCHING_REFSPEC;

const forceOf = (written: ReadonlyArray<string>): Force =>
  written.includes(FORCED_MATCHING_REFSPEC) ? 'force' : 'normal';

const DEFAULT_MATCHING_PLAN: PushRefspecPlan = {
  kind: 'matching',
  force: 'normal',
  refspecs: [],
  written: [],
};

const planWrittenRefspecs = (all: ReadonlyArray<string>): PushRefspecPlan => {
  const written = all.filter((spec) => !isMatchingRefspec(spec));
  const refspecs = written.map(parseRefspec);
  const matching = all.filter(isMatchingRefspec);
  return matching.length === 0
    ? { kind: 'explicit', refspecs, written }
    : { kind: 'matching', force: forceOf(matching), refspecs, written };
};

export interface PushRefspecOptions {
  readonly refspecs?: ReadonlyArray<string>;
  readonly remote?: string;
}

/**
 * Decide the refspecs to push, before the remote is contacted.
 *
 * Explicit `opts.refspecs` always win, regardless of `push.default`;
 * a written `:` / `+:` selects the matching plan, carrying the explicit
 * refspecs written beside it.
 * `push.default=current` computes the current-branch same-named refspec
 * and refuses on a detached HEAD. `push.default=nothing` always refuses,
 * regardless of HEAD state. `push.default=upstream` refuses on a detached
 * HEAD, then refuses a triangular workflow (the resolved push remote is
 * not the branch's fetch remote) even when no upstream is configured —
 * that triangular check dominates — then refuses when no
 * `branch.<name>.merge` is configured, and otherwise pushes to the
 * configured upstream ref. `push.default=simple` — and unset, which
 * behaves as `simple` (git's own default) — refuses on a detached HEAD,
 * then treats a triangular workflow like `current` (pushes the same-named
 * ref, no upstream needed), then refuses when no `branch.<name>.merge` is
 * configured, then refuses when the configured upstream's short name
 * differs from the current branch, and otherwise pushes to it.
 * `push.default=matching` is HEAD-independent (works detached) and defers
 * entirely: it needs the wire advertisement to know which local branches
 * the remote already carries, so it returns an unresolved `matching` plan
 * for `finalizePushRefspecs` to expand once that advertisement — and the
 * local branch list — are in hand.
 */
export const planPushRefspecs = async (
  config: ParsedConfig,
  opts: PushRefspecOptions,
  head: HeadState,
): Promise<PushRefspecPlan> => {
  if (opts.refspecs !== undefined && opts.refspecs.length > 0) {
    return planWrittenRefspecs(opts.refspecs);
  }
  if (config.push?.default === 'current') {
    return planCurrent(head);
  }
  if (config.push?.default === 'nothing') {
    throw pushDefaultNothing();
  }
  if (config.push?.default === 'upstream') {
    return planUpstream(config, opts, head);
  }
  if (config.push?.default === 'matching') {
    return DEFAULT_MATCHING_PLAN;
  }
  return planSimple(config, opts, head);
};

const fixedPlan = (spec: string): PushRefspecPlan => ({
  kind: 'fixed',
  refspecs: [parseRefspec(spec)],
  written: [spec],
});

const planCurrent = (head: HeadState): PushRefspecPlan => {
  const branch = branchRefFromHead(head);
  if (branch === undefined) {
    throw pushDetachedNoRefspec();
  }
  return fixedPlan(`${branch}:${branch}`);
};

/**
 * The push/fetch remote resolution for the current branch, computed once so
 * `upstream` and `simple` (which layers a name-mismatch check on top) can
 * share it.
 */
interface BranchRemoteInfo {
  readonly branchFull: RefName;
  readonly fetchRemote: string;
  readonly pushRemote: string;
  readonly triangular: boolean;
  /** `branch.<name>.merge` — git's `merge[0]`, an upstream only with a `branch.<name>.remote`. */
  readonly merge: string | undefined;
  readonly mergeCount: number;
}

const resolveBranchRemoteInfo = (
  config: ParsedConfig,
  opts: PushRefspecOptions,
  branchFull: RefName,
): BranchRemoteInfo => {
  const cur = shortBranchName(branchFull);
  const fetchRemote = defaultRemoteName(config, undefined, cur);
  const pushRemote = resolvePushRemote(config, opts.remote, cur);
  const tracking = config.branch?.get(cur);
  return {
    branchFull,
    fetchRemote,
    pushRemote,
    triangular: pushRemote !== fetchRemote,
    merge: tracking?.remote !== undefined ? tracking.merge : undefined,
    mergeCount: tracking?.merges?.length ?? 0,
  };
};

/** git's `get_upstream_ref`: the branch's one upstream, refusing none or several. */
const upstreamRef = (info: BranchRemoteInfo): string => {
  if (info.merge === undefined) throw noUpstreamConfigured(info.branchFull);
  if (info.mergeCount > 1) throw pushMultipleUpstreams(info.branchFull);
  return info.merge;
};

const planUpstream = (
  config: ParsedConfig,
  opts: PushRefspecOptions,
  head: HeadState,
): PushRefspecPlan => {
  const branch = branchRefFromHead(head);
  if (branch === undefined) {
    throw pushDetachedNoRefspec();
  }
  const info = resolveBranchRemoteInfo(config, opts, branch);
  if (info.triangular) {
    throw pushRemoteNotUpstream(info.pushRemote, info.branchFull);
  }
  return fixedPlan(`${info.branchFull}:${upstreamRef(info)}`);
};

/**
 * `simple` — git's own default when `push.default` is unset. A triangular
 * workflow is treated like `current` (same-named ref, no upstream needed);
 * a central workflow requires a configured upstream whose short name
 * matches the current branch, refusing `PUSH_UPSTREAM_NAME_MISMATCH`
 * otherwise (the one guard `upstream` mode does not apply).
 */
const planSimple = (
  config: ParsedConfig,
  opts: PushRefspecOptions,
  head: HeadState,
): PushRefspecPlan => {
  const branch = branchRefFromHead(head);
  if (branch === undefined) {
    throw pushDetachedNoRefspec();
  }
  const info = resolveBranchRemoteInfo(config, opts, branch);
  const branchFull = info.branchFull;
  if (info.triangular) {
    return fixedPlan(`${branchFull}:${branchFull}`);
  }
  const upstream = RefName.from(upstreamRef(info));
  if (shortBranchName(upstream) !== shortBranchName(branchFull)) {
    throw pushUpstreamNameMismatch(branchFull, upstream);
  }
  return fixedPlan(`${branchFull}:${upstream}`);
};

/**
 * Resolve a plan against the remote's ref advertisement. `explicit`/`fixed`
 * return the already-resolved `explicit` refspecs. `matching` returns them
 * first, then one `<b>:<b>` refspec per local `refs/heads/<b>` that the push
 * remote also advertises under `refs/heads/` and no explicit entry claims as
 * its destination, each carrying the plan's force — a local branch absent from
 * the advertisement is simply not pushed (no refusal).
 */
export const finalizePushRefspecs = (
  plan: PushRefspecPlan,
  explicit: ReadonlyArray<ParsedRefspec>,
  adv: Advertisement,
  localHeads: ReadonlyArray<RefName>,
): ReadonlyArray<ParsedRefspec> =>
  plan.kind === 'matching'
    ? [
        ...explicit,
        ...expandMatching(plan.force, new Set(explicit.map((p) => p.dst)), adv, localHeads),
      ]
    : explicit;

const expandMatching = (
  force: Force,
  claimed: ReadonlySet<string>,
  adv: Advertisement,
  localHeads: ReadonlyArray<RefName>,
): ReadonlyArray<ParsedRefspec> => {
  const isHeadRef = (ref: AdvertisedRef): boolean => ref.name.startsWith(HEADS_PREFIX);
  // Stryker disable next-line MethodExpression: equivalent — the filter only removes non-head advertised refs (tags, HEAD); membership is queried solely for localHeads, all refs/heads/-prefixed, so filtered and unfiltered sets agree on every queried value.
  const advertisedHeads = new Set(adv.refs.filter(isHeadRef).map((ref) => ref.name));
  return localHeads
    .filter((branch) => advertisedHeads.has(branch) && !claimed.has(branch))
    .map((branch) => ({ force, src: branch, dst: branch, isDelete: false, origin: 'listed' }));
};
