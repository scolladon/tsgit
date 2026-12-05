/**
 * git's `match_explicit_refs` source check: every explicit push source is
 * settled against the local refs before the transport opens.
 */
import { type PushUnmatchedSource, pushSourceUnmatched } from '../../../domain/commands/error.js';
import type { RefName } from '../../../domain/objects/index.js';
import { refCandidates } from '../../../domain/refs/ref-candidates.js';
import type { Context } from '../../../ports/context.js';
import { resolveRefOrMissing } from '../../primitives/resolve-ref.js';
import { readLocalPushRefs } from './local-push-refs.js';
import { type LocalPushRefs, type MatchedSource, matchPushSource } from './push-explicit-match.js';
import type { PushRefspecPlan } from './push-refspecs.js';
import { warnSkipped } from './refname-ambiguity.js';
import { parseRefspec } from './refspec.js';
import { anonymizeRemoteUrl } from './remote-url.js';

const NO_LOCAL_REFS: LocalPushRefs = { names: [], symrefs: new Map() };

/** A source `match_explicit` settled: the refspec as written, and what its source resolved to. */
export interface CheckedSource {
  readonly written: string;
  readonly source: MatchedSource;
}

/** The plan with every explicit source checked; `sources` lines up with the plan's refspecs. */
export interface CheckedPlan {
  readonly plan: PushRefspecPlan;
  readonly local: LocalPushRefs;
  readonly sources: ReadonlyArray<CheckedSource | undefined>;
}

const isUnmatchedSource = (
  checked: CheckedSource | PushUnmatchedSource | undefined,
): checked is PushUnmatchedSource => checked !== undefined && 'reason' in checked;

/** One refspec's source, as written: settled, refused, or `undefined` for a delete. */
const checkSource = async (
  ctx: Context,
  local: LocalPushRefs,
  written: string,
): Promise<CheckedSource | PushUnmatchedSource | undefined> => {
  const parsed = parseRefspec(written);
  if (parsed.isDelete) return undefined;
  const match = matchPushSource(written, parsed, local);
  if (match.kind === 'ambiguous') return { src: match.src, reason: 'ambiguous' };
  if (match.kind === 'matched') return { written, source: { src: match.src, ref: match.ref } };
  warnDanglingCandidates(ctx, local, match.src);
  const resolved = await resolveRefOrMissing(ctx, match.candidate as RefName);
  if (resolved === undefined) return { src: match.src, reason: 'no-match' };
  return { written, source: { src: match.candidate, ref: match.ref } };
};

const DANGLING_SYMREF = 'dangling-symref';

/** git's `expand_ref` warning for each gitrevisions candidate of a source that falls back: a symref resolving to no ref. */
const warnDanglingCandidates = (ctx: Context, local: LocalPushRefs, src: string): void => {
  for (const candidate of refCandidates(src)) {
    const unresolved = local.symrefs.has(candidate) && !local.names.includes(candidate);
    if (unresolved) warnSkipped(ctx, candidate, DANGLING_SYMREF);
  }
};

/**
 * git's `match_explicit_refs` checks every source before the transport opens:
 * one a ref pair shares, or no ref has, is refused with all the others, and
 * nothing is connected to, hooked or sent. A plan with no written refspec
 * (a bare matching refspec, `push.default=matching`) has no source to check.
 */
export const matchPushSources = async (
  ctx: Context,
  plan: PushRefspecPlan,
  url: string,
): Promise<CheckedPlan> => {
  // Equivalent mutant, deliberately not suppressed — with no written refspec the
  // fall-through reads the refs side-effect free and returns the same empty sources;
  // this guard only skips that ref listing on every matching push.
  if (plan.written.length === 0) return { plan, local: NO_LOCAL_REFS, sources: [] };
  const local = await readLocalPushRefs(ctx);
  const { settled, unmatched } = await collectSources(ctx, local, plan.written);
  if (unmatched.length === 0) return { plan, local, sources: settled };
  for (const entry of unmatched) logUnmatchedSource(ctx, entry);
  throw pushSourceUnmatched(anonymizeRemoteUrl(url), unmatched);
};

/** Every refspec's source in order: those settled, aligned with the refspecs, and those refused. */
const collectSources = async (
  ctx: Context,
  local: LocalPushRefs,
  written: ReadonlyArray<string>,
): Promise<{
  readonly settled: ReadonlyArray<CheckedSource | undefined>;
  readonly unmatched: ReadonlyArray<PushUnmatchedSource>;
}> => {
  const settled: Array<CheckedSource | undefined> = [];
  const unmatched: PushUnmatchedSource[] = [];
  for (const spec of written) {
    const checked = await checkSource(ctx, local, spec);
    if (isUnmatchedSource(checked)) unmatched.push(checked);
    else settled.push(checked);
  }
  return { settled, unmatched };
};

const logUnmatchedSource = (ctx: Context, { src, reason }: PushUnmatchedSource): void => {
  const message =
    reason === 'ambiguous'
      ? `src refspec ${src} matches more than one`
      : `src refspec ${src} does not match any`;
  ctx.logger?.error?.(message, { src, reason });
};
