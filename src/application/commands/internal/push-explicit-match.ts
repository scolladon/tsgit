/**
 * git's `match_explicit` for a refspec that pushes: its source is matched
 * against the local refs and its destination against the remote's, as
 * `count_refspec_match` does, and a destination nothing matches is either a
 * full `refs/` name or guessed under the namespace the source lives in. A side
 * git refuses to resolve keeps the spelling `parseRefspec` gave it.
 */
import { HEADS_PREFIX, TAGS_PREFIX } from '../../../domain/refs/ref-prefixes.js';
import { refspecMatches } from './push-delete-target.js';
import type { ParsedRefspec } from './refspec.js';

export interface LocalPushRefs {
  /** Every local ref under `refs/`. */
  readonly names: ReadonlyArray<string>;
  /** Each local symref, `HEAD` included, onto the ref it finally resolves to. */
  readonly symrefs: ReadonlyMap<string, string>;
}

export type ExplicitMatch =
  | { readonly kind: 'matched'; readonly src: string; readonly dst: string }
  | { readonly kind: 'unmatched'; readonly dst: string; readonly reason: 'ambiguous' };

/** The source side as git settled it: the full name pushed, and the ref it reads a default destination from. */
export interface MatchedSource {
  readonly src: string;
  readonly ref: string | undefined;
}

/** `ambiguous` and `fallback` carry the source as written, the text git's refusal names. */
export type SourceMatch =
  | { readonly kind: 'matched'; readonly src: string; readonly ref: string }
  | { readonly kind: 'ambiguous'; readonly src: string }
  | {
      readonly kind: 'fallback';
      readonly src: string;
      readonly candidate: string;
      readonly ref: string | undefined;
    };

const REFS_PREFIX = 'refs/';
const FORCE_PREFIX = '+';

/** The sides as written: the force mark dropped, `undefined` for a missing destination. */
const writtenSides = (raw: string): { readonly src: string; readonly dst: string | undefined } => {
  const body = raw.startsWith(FORCE_PREFIX) ? raw.slice(1) : raw;
  const colon = body.lastIndexOf(':');
  return colon === -1
    ? { src: body, dst: undefined }
    : { src: body.slice(0, colon), dst: body.slice(colon + 1) };
};

const uniqueMatch = (pattern: string, names: ReadonlyArray<string>): string | undefined => {
  const matches = refspecMatches(pattern, names);
  return matches.length === 1 ? matches[0] : undefined;
};

/** git's `one_local_ref`: a ref only one level below `refs/` (`refs/stash`) is no push source candidate. */
const isPushCandidate = (name: string): boolean => name.indexOf('/', REFS_PREFIX.length) !== -1;

/**
 * git's source half of `match_explicit`: the candidates exclude one-level refs,
 * two of them are ambiguous, and none falls back to the name `parseRefspec`
 * spelled — a source that exists when it resolves, a missing one when it does not.
 */
export const matchPushSource = (
  raw: string,
  parsed: ParsedRefspec,
  local: LocalPushRefs,
): SourceMatch => {
  const { src } = writtenSides(raw);
  const candidates = refspecMatches(src, local.names.filter(isPushCandidate));
  if (candidates.length > 1) return { kind: 'ambiguous', src };
  const [only] = candidates;
  if (only !== undefined) return { kind: 'matched', src: only, ref: only };
  const ref = uniqueMatch(src, local.names);
  return { kind: 'fallback', src, candidate: ref ?? parsed.src, ref };
};

/** git's `guess_ref`: a new destination lands beside the branch or tag pushed. */
const guessRef = (name: string, peer: string | undefined): string | undefined => {
  if (peer?.startsWith(HEADS_PREFIX) === true) return `${HEADS_PREFIX}${name}`;
  if (peer?.startsWith(TAGS_PREFIX) === true) return `${TAGS_PREFIX}${name}`;
  return undefined;
};

/** A missing destination is the source's own name, a symref's only when it is a branch. */
const defaultDestination = (
  src: string,
  matched: string | undefined,
  local: LocalPushRefs,
): string | undefined => {
  const target = local.symrefs.get(src);
  if (target === undefined) return matched;
  return target.startsWith(HEADS_PREFIX) ? target : undefined;
};

export const matchExplicitPush = (
  raw: string,
  parsed: ParsedRefspec,
  source: MatchedSource,
  local: LocalPushRefs,
  remoteNames: ReadonlyArray<string>,
): ExplicitMatch => {
  const written = writtenSides(raw);
  const { src, ref } = source;
  const dstValue = written.dst ?? defaultDestination(src, ref, local) ?? parsed.dst;
  const matches = refspecMatches(dstValue, remoteNames);
  if (matches.length > 1) return { kind: 'unmatched', dst: dstValue, reason: 'ambiguous' };
  const peer = local.symrefs.get(src) ?? ref;
  const dst =
    matches[0] ??
    (dstValue.startsWith(REFS_PREFIX) ? dstValue : (guessRef(dstValue, peer) ?? parsed.dst));
  return { kind: 'matched', src, dst };
};
