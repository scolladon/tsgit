import { invalidOption } from '../commands/error.js';
import { tokenizeIgnorePattern } from '../ignore/index.js';
import { coneLookup, coneMatcher, parseCone } from './cone.js';
import { compileSparseRule, nonConeMatcher } from './non-cone.js';
import { patternLines } from './pattern-lines.js';
import type {
  SparseMatcher,
  SparseMatchOptions,
  SparseRule,
  SparseSpec,
} from './sparse-pattern.js';

/** Maximum UTF-8 byte length of a single sparse-checkout pattern, as kept from its line. */
export const MAX_SPARSE_PATTERN_BYTES = 256;
/** Maximum number of patterns in a sparse-checkout file, the empty ones left out. */
export const MAX_SPARSE_PATTERNS = 2048;

const PATTERN_ENCODER = new TextEncoder();

/** Result of parsing a sparse-checkout pattern file. */
export interface ParsedSparseCheckout {
  readonly spec: SparseSpec;
  /** True when a cone-mode parse fell back to non-cone matching. */
  readonly degraded: boolean;
}

const assertPatternSize = (pattern: string): void => {
  if (PATTERN_ENCODER.encode(pattern).byteLength <= MAX_SPARSE_PATTERN_BYTES) return;
  throw invalidOption('patterns', `pattern exceeds max length ${MAX_SPARSE_PATTERN_BYTES} bytes`);
};

/** Compile kept patterns, at most `MAX_SPARSE_PATTERNS` of at most `MAX_SPARSE_PATTERN_BYTES` each. */
const compileRules = (
  patterns: ReadonlyArray<string>,
  options: { readonly caseFold?: boolean } = {},
): ReadonlyArray<SparseRule> => {
  if (patterns.length > MAX_SPARSE_PATTERNS) {
    throw invalidOption('patterns', `pattern file exceeds max ${MAX_SPARSE_PATTERNS} patterns`);
  }
  return patterns.map((pattern) => {
    assertPatternSize(pattern);
    return compileSparseRule(tokenizeIgnorePattern(pattern), pattern, options);
  });
};

/**
 * An empty pattern matches only the root or a path with a final slash, and no
 * caller here asks a sparse matcher about either: it is not compiled. Git does
 * ask with a final slash, as about an untracked embedded repository it adds.
 */
const nonConeSpecOf = (text: string): SparseSpec => ({
  mode: 'no-cone',
  rules: compileRules(patternLines(text).filter((pattern) => pattern !== '')),
});

/**
 * Parse a `.git/info/sparse-checkout` pattern file. When `coneRequested` is
 * true, a cone-shaped file parses to a cone spec; a non-cone-shaped file
 * falls back to non-cone matching with `degraded: true`. `options` bear on the
 * cone shape only: the rules are compiled as written.
 */
export const parseSparseCheckout = (
  text: string,
  coneRequested: boolean,
  options: SparseMatchOptions = {},
): ParsedSparseCheckout => {
  if (coneRequested) {
    const cone = parseCone(text, options);
    if (cone !== undefined) return { spec: cone, degraded: false };
    return { spec: nonConeSpecOf(text), degraded: true };
  }
  return { spec: nonConeSpecOf(text), degraded: false };
};

/**
 * Build a matcher from a parsed sparse spec, dispatching on its mode. With
 * `ignoreCase` (git's `core.ignorecase`) the patterns match ASCII
 * case-insensitively.
 */
export const buildSparseMatcher = (
  spec: SparseSpec,
  options: SparseMatchOptions = {},
): SparseMatcher => {
  if (spec.mode === 'cone') return coneMatcher(spec, options);
  if (options.ignoreCase !== true) return nonConeMatcher(spec.rules);
  // Rules are compiled before the case rule is known: compile their patterns again, folded.
  return nonConeMatcher(
    compileRules(
      spec.rules.map((rule) => rule.source),
      { caseFold: true },
    ),
  );
};

/**
 * `buildSparseMatcher` for a path looked up on its own, outside any walk of the
 * index: git's `path_in_sparse_checkout`. The two part ways only over a cone
 * file written by hand, whose directories may lack their parents.
 */
export const buildSparseLookup = (
  spec: SparseSpec,
  options: SparseMatchOptions = {},
): SparseMatcher =>
  spec.mode === 'cone' ? coneLookup(spec, options) : buildSparseMatcher(spec, options);
