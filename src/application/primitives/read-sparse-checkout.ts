/**
 * Read the `.git/info/sparse-checkout` pattern file and build the matcher
 * every sparse-aware consumer gates on. No working-tree mutation — pure read
 * side over ports + domain + `readSparseConfig`.
 */
import { sparsePatternFileTooLarge } from '../../domain/commands/error.js';
import { TsgitError } from '../../domain/error.js';
import { decodeEscapingInvalid, markLength } from '../../domain/objects/encoding.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import {
  buildSparseMatcher,
  type ParsedSparseCheckout,
  parseSparseCheckout,
  type SparseMatcher,
  type SparseMatchOptions,
  type SparseSpec,
} from '../../domain/sparse/index.js';
import { buildSparseLookup } from '../../domain/sparse/parse-sparse-checkout.js';
import type { Context } from '../../ports/context.js';
import { readConfig } from './config-read.js';
import { sparseCheckoutPath } from './path-layout.js';
import { readSparseConfig } from './read-sparse-config.js';

/**
 * Hard cap on the `.git/info/sparse-checkout` file — 1 MiB, mirroring
 * `MAX_GITIGNORE_BYTES`. A plain literal (not `1024 * 1024`) so a boundary test
 * keyed on the constant cannot drift with an arithmetic mutation of it.
 */
export const MAX_SPARSE_PATTERN_FILE_BYTES = 1_048_576;

/**
 * Read `.git/info/sparse-checkout` as text, a byte outside UTF-8 kept as its escape. An absent file yields
 * `undefined`; a file whose byte length exceeds
 * `MAX_SPARSE_PATTERN_FILE_BYTES` throws `SPARSE_PATTERN_FILE_TOO_LARGE`
 * (checked before decode so an over-cap file never reaches the decoder).
 */
export const readSparsePatternText = async (ctx: Context): Promise<string | undefined> => {
  const path = sparseCheckoutPath(ctx.layout.gitDir);
  let bytes: Uint8Array;
  try {
    bytes = await ctx.fs.read(path);
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
  if (bytes.byteLength > MAX_SPARSE_PATTERN_FILE_BYTES) {
    throw sparsePatternFileTooLarge(
      'info/sparse-checkout' as FilePath,
      bytes.byteLength,
      MAX_SPARSE_PATTERN_FILE_BYTES,
    );
  }
  const text = decodeEscapingInvalid(bytes);
  return text.slice(markLength(text));
};

/** How the patterns compare paths: `core.ignorecase` folds ASCII case, as git's path comparison does. */
export const readSparseMatchOptions = async (ctx: Context): Promise<SparseMatchOptions> => ({
  ignoreCase: (await readConfig(ctx)).core?.ignoreCase === true,
});

/** Log that a cone was asked for and the pattern file is not one: its lines are then matched as patterns. */
export const warnIfDegraded = (ctx: Context, parsed: ParsedSparseCheckout): void => {
  if (!parsed.degraded) return;
  ctx.logger?.warn?.(
    '.git/info/sparse-checkout is not cone-shaped; falling back to non-cone matching',
  );
};

/** The patterns in force in the current repository, and how they compare paths. */
interface SparsePatternsInForce {
  readonly spec: SparseSpec;
  readonly matchOptions: SparseMatchOptions;
}

const loadSparsePatterns = async (ctx: Context): Promise<SparsePatternsInForce | undefined> => {
  const { enabled, cone: coneRequested } = await readSparseConfig(ctx);
  if (!enabled) return undefined;
  const text = await readSparsePatternText(ctx);
  if (text === undefined) return undefined;
  const matchOptions = await readSparseMatchOptions(ctx);
  const parsed = parseSparseCheckout(text, coneRequested, matchOptions);
  warnIfDegraded(ctx, parsed);
  return { spec: parsed.spec, matchOptions };
};

/**
 * Build the sparse matcher for the current repository. Returns `undefined`
 * when the resolved `core.sparseCheckout` is falsy/absent, or when the pattern
 * file is absent: git skips the sparse step when it cannot read the file, so
 * callers behave exactly as a non-sparse repo. Otherwise the matcher is parsed in
 * the mode `core.sparseCheckoutCone` dictates; a cone file that degrades to
 * non-cone matching logs one warning. Under `core.ignorecase` the patterns
 * match ASCII case-insensitively.
 */
export const loadSparseMatcher = async (ctx: Context): Promise<SparseMatcher | undefined> => {
  const patterns = await loadSparsePatterns(ctx);
  return patterns && buildSparseMatcher(patterns.spec, patterns.matchOptions);
};

/**
 * `loadSparseMatcher` for a command that looks a path up on its own, as git's
 * `add` and `reset --mixed` do, instead of walking the index from the root.
 */
export const loadSparseLookup = async (ctx: Context): Promise<SparseMatcher | undefined> => {
  const patterns = await loadSparsePatterns(ctx);
  return patterns && buildSparseLookup(patterns.spec, patterns.matchOptions);
};
