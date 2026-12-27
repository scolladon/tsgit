import fc from 'fast-check';

import { tokenizeConfig } from '../../../../src/application/primitives/config-read.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type {
  AuthorIdentity,
  FilePath,
  ObjectId,
  Tree,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { arbObjectId } from '../../domain/objects/arbitraries.js';

/**
 * Shared property-test arbitraries for the application/primitives family.
 *
 * Commit-DAG generators for merge-base properties: a `DagSpec` is a
 * topologically-ordered node list where node `i` may only parent earlier
 * indices, so every generated graph is acyclic by construction.
 */

/**
 * Characters that exercise every grammar branch of the subsection writer/reader:
 * mandatory escape targets (`\`, `"`), raw-emitted but structurally sensitive
 * chars (`]`, CR), and comment triggers (`#`, `;`).
 */
const SUBSECTION_SPECIAL_CHARS = [
  '"', // must be escaped to `\"`
  '\\', // must be escaped to `\\` (first)
  ']', // written raw inside quotes — would break an unquoted header
  '\r', // CR — written raw inside quotes, round-trips
  '#', // comment trigger — written raw inside quotes
  ';', // comment trigger — written raw inside quotes
  ' ', // space — ordinary inside a quoted subsection
  '\t', // TAB — ordinary content inside a quoted subsection
  '\x01', // C0 control — passed through raw
  '\x7f', // DEL — passed through raw
];

/**
 * Single character arbitrary biased toward subsection-grammar-exercising
 * special chars plus ordinary printable ASCII.
 * Excludes LF (`\n`) and NUL (`\0`) — the two chars git rejects.
 */
const arbSubsectionUnit = (): fc.Arbitrary<string> =>
  fc.oneof(
    fc.constantFrom(...SUBSECTION_SPECIAL_CHARS),
    fc.integer({ min: 0x20, max: 0x7e }).map((cp) => String.fromCodePoint(cp)),
  );

/**
 * Generator over the full LF/NUL-free subsection-name domain (up to 1024 chars).
 * Includes the empty string. Combines a wide full-unicode generator (with LF and
 * NUL stripped) and a specials-biased generator so shrunk counterexamples stay
 * readable and grammar branch coverage is high.
 */
export const subsectionName = (): fc.Arbitrary<string> => {
  // Wide: full unicode with LF and NUL stripped.
  const wide = fc.string({ unit: 'binary', maxLength: 1024 }).map((s) => s.replace(/[\n\0]/g, ''));

  // Biased: strings built from grammar-exercising specials + printable ASCII.
  const biased = fc.string({ unit: arbSubsectionUnit(), maxLength: 1024 });

  return fc.oneof(wide, biased);
};

// ---------------------------------------------------------------------------
// Config-file generators for surgery-preservation property tests
// ---------------------------------------------------------------------------

/**
 * Characters valid inside a config value that the tokenizer handles as
 * plain content — excludes `\`, `"`, `#`, `;` (comment triggers), and
 * leading/trailing space (so generated values never need quoting and are
 * always tokenized as single-line entries).
 */
const CONFIG_VALUE_CHARS = fc.integer({ min: 0x21, max: 0x7e }).map((cp) => {
  const ch = String.fromCodePoint(cp);
  if (ch === '\\' || ch === '"' || ch === '#' || ch === ';') return 'x';
  return ch;
});

/**
 * A grammar-safe config value: 1–12 printable ASCII chars with no special
 * characters that would trigger quoting or comment parsing.
 */
const arbSafeValue = (): fc.Arbitrary<string> =>
  fc.string({ unit: CONFIG_VALUE_CHARS, minLength: 1, maxLength: 12 });

/**
 * A valid config key: first char alpha, rest alnum or dash, length 1–8.
 * Kept short so collision probability between generated blocks is meaningful.
 */
export const arbConfigKey = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.integer({ min: 0x61, max: 0x7a }).map((cp) => String.fromCodePoint(cp)), // a–z
      fc.array(
        fc.oneof(
          fc.integer({ min: 0x61, max: 0x7a }).map((cp) => String.fromCodePoint(cp)),
          fc.integer({ min: 0x30, max: 0x39 }).map((cp) => String.fromCodePoint(cp)),
          fc.constant('-'),
        ),
        { minLength: 0, maxLength: 7 },
      ),
    )
    .map(([first, rest]) => first + rest.join(''));

/** Section names drawn from a small pool so duplicate-block cases occur. */
const ARB_SECTIONS = ['a', 'b', 'zed'] as const;

/** Subsections: empty string (no subsection) or a short alnum string. */
const arbSubsectionOrNone = (): fc.Arbitrary<string | undefined> =>
  fc.oneof(
    fc.constant(undefined),
    fc
      .string({
        unit: fc.integer({ min: 0x61, max: 0x7a }).map((cp) => String.fromCodePoint(cp)),
        minLength: 1,
        maxLength: 4,
      })
      .map((s) => s),
  );

/**
 * A single body item: one of —
 *  - single-line valued entry
 *  - valueless entry
 *  - multi-line entry (head + 1–2 continuation tails, including key-lookalike
 *    and header-lookalike tails, to exercise K/L-style misclassification guards)
 *  - comment line
 *  - blank line
 *
 * Values use `arbSafeValue` so `tokenizeConfig` is total over the generated text.
 */
const arbBodyItem = (): fc.Arbitrary<string> =>
  fc.oneof(
    // single-line valued entry
    fc.tuple(arbConfigKey(), arbSafeValue()).map(([k, v]) => `\t${k} = ${v}\n`),
    // valueless entry
    arbConfigKey().map((k) => `\t${k}\n`),
    // multi-line entry: head line + 1 or 2 tail lines
    fc
      .tuple(
        arbConfigKey(),
        arbSafeValue(),
        fc.oneof(
          // plain continuation tail
          arbSafeValue().map((v) => `   ${v}\n`),
          // key-lookalike tail (exercises K-case: looks like `url = fake`)
          fc.tuple(arbConfigKey(), arbSafeValue()).map(([k, v]) => `\t${k} = ${v}\n`),
          // header-lookalike tail (exercises L-case: looks like `[section]`)
          fc.constantFrom('[lookalike]', '[b]', '[zed "x"]').map((h) => `${h}\n`),
        ),
        // optional bare mid value — when present the entry chains two tails
        fc.option(arbSafeValue(), { nil: undefined }),
      )
      .map(([k, v, finalTail, midValue]) => {
        const head = `\t${k} = ${v}`;
        if (midValue !== undefined) {
          // two tails: head\<LF>   mid\<LF>finalTail<LF>
          return `${head}\\\n   ${midValue}\\\n${finalTail}`;
        }
        // one tail: head\<LF>finalTail<LF>
        return `${head}\\\n${finalTail}`;
      }),
    // comment line
    fc.constantFrom('# a comment\n', '; another comment\n'),
    // blank line
    fc.constant('\n'),
  );

/** A complete `[section]` or `[section "sub"]` header line. */
const arbHeader = (): fc.Arbitrary<{
  readonly text: string;
  readonly section: string;
  readonly subsection: string | undefined;
}> =>
  fc
    .tuple(fc.constantFrom(...ARB_SECTIONS), arbSubsectionOrNone())
    .map(([section, subsection]) => ({
      text: subsection !== undefined ? `[${section} "${subsection}"]\n` : `[${section}]\n`,
      section,
      subsection,
    }));

/**
 * Arbitrary of one config block: a header followed by 0–4 body items.
 * Section names from `ARB_SECTIONS` so collisions (duplicate blocks) occur.
 */
export const configEntryBlock = (): fc.Arbitrary<string> =>
  fc
    .tuple(arbHeader(), fc.array(arbBodyItem(), { minLength: 0, maxLength: 4 }))
    .map(([header, items]) => header.text + items.join(''));

/**
 * Arbitrary of one same-line block: a header carrying a `key = value` (or
 * valueless `key`) on its own physical line, followed by 0–3 body items.
 * Models git's `[s] key = v` form, which the writer must split on replace and
 * prune on unset while leaving the head verbatim for unrelated operations.
 */
export const configFileWithSameLineBlock = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom(...ARB_SECTIONS),
      arbConfigKey(),
      fc.option(arbSafeValue(), { nil: undefined }),
      fc.array(arbBodyItem(), { minLength: 0, maxLength: 3 }),
    )
    .map(([section, key, value, items]) => {
      const head =
        value === undefined ? `[${section}] ${key}\n` : `[${section}] ${key} = ${value}\n`;
      return head + items.join('');
    });

/**
 * Arbitrary of a complete LF-terminated config file: 1–4 blocks concatenated.
 * Always ends with `\n` (the last block item always terminates with LF).
 */
export const configFile = (): fc.Arbitrary<string> =>
  fc.array(configEntryBlock(), { minLength: 1, maxLength: 4 }).map((blocks) => blocks.join(''));

/**
 * Like `configFile`, but each block is independently chosen to be either a
 * plain block or a same-line block (`[s] key = v`), so surgery-preservation
 * properties also exercise the header-split path. Always LF-terminated.
 */
export const configFileMaybeSameLine = (): fc.Arbitrary<string> =>
  fc
    .array(fc.oneof(configEntryBlock(), configFileWithSameLineBlock()), {
      minLength: 1,
      maxLength: 4,
    })
    .map((blocks) => blocks.join(''));

/**
 * A config file plus an operation target whose section comes from the same
 * pool the blocks draw from and whose key is biased (3:1) toward keys already
 * present in the file, so surgery properties exercise the existing-entry
 * paths (multi-line replace/remove, orphan-tail detection) on most runs
 * instead of degenerating to insert-new/no-op.
 */
export const configFileWithTarget = (): fc.Arbitrary<{
  readonly file: string;
  readonly section: string;
  readonly key: string;
}> =>
  configFileMaybeSameLine().chain((file) => {
    const presentKeys = [
      ...new Set(
        tokenizeConfig(file).flatMap((t) => (t.kind === 'entry' && t.key !== '' ? [t.key] : [])),
      ),
    ];
    const key =
      presentKeys.length === 0
        ? arbConfigKey()
        : fc.oneof(
            { weight: 3, arbitrary: fc.constantFrom(...presentKeys) },
            { weight: 1, arbitrary: arbConfigKey() },
          );
    return fc.record({
      file: fc.constant(file),
      section: fc.constantFrom(...ARB_SECTIONS),
      key,
    });
  });

/**
 * Arbitrary of config text whose headers may share a line with the next header or entry, and
 * whose lines end with LF or CRLF; the last one may have no end.
 */
export const chainedConfigText = (): fc.Arbitrary<string> => {
  const end = fc.constantFrom('\n', '\r\n');
  const header = fc.constantFrom('[a]', '[A]', '[a "x"]', '[a.x]', '[b]', '[b "x"]');
  const entry = fc
    .tuple(fc.constantFrom('', '\t', ' '), fc.constantFrom('k', 'K', 'j'), arbChainedValue(), end)
    .map((parts) => parts.join(''));
  const comment = fc.tuple(fc.constantFrom('# c', '; [a]'), end).map((parts) => parts.join(''));
  return fc
    .array(fc.oneof(header, header, entry, entry, comment, end), { maxLength: 10 })
    .map((pieces) => `[b]\n${pieces.join('')}`);
};

const arbChainedValue = (): fc.Arbitrary<string> =>
  fc.constantFrom('', ' = v', '=v', ' = "q ; r"', ' = v # c', ' = v \\\n w', ' = v  ');

export interface DagNodeSpec {
  readonly parents: readonly number[];
  readonly ts: number;
}

export type DagSpec = readonly DagNodeSpec[];

export const dagSpecArb = (
  options: { readonly maxNodes?: number; readonly maxFanIn?: number } = {},
): fc.Arbitrary<DagSpec> => {
  const maxNodes = options.maxNodes ?? 8;
  const maxFanIn = options.maxFanIn ?? 3;
  return fc.integer({ min: 1, max: maxNodes }).chain((n) =>
    fc.tuple(
      ...Array.from({ length: n }, (_unused, i) =>
        fc.record({
          parents:
            i === 0
              ? fc.constant<number[]>([])
              : fc.uniqueArray(fc.integer({ min: 0, max: i - 1 }), {
                  maxLength: Math.min(maxFanIn, i),
                }),
          ts: fc.integer({ min: 1, max: 1_000_000 }),
        }),
      ),
    ),
  );
};

const AUTHOR: AuthorIdentity = {
  name: 'Prop',
  email: 'p@p.com',
  timestamp: 1,
  timezoneOffset: '+0000',
};

const emptyTreeId = async (ctx: Context): Promise<ObjectId> => {
  const tree: Tree = { type: 'tree', entries: [], id: '' as ObjectId };
  return writeObject(ctx, tree);
};

/** Materialise a `DagSpec` into real commits; index `i` maps to the returned oid `i`. */
export const buildDag = async (ctx: Context, spec: DagSpec): Promise<ObjectId[]> => {
  const treeId = await emptyTreeId(ctx);
  const ids: ObjectId[] = [];
  for (let i = 0; i < spec.length; i += 1) {
    const parents = spec[i]!.parents.map((p) => ids[p]!);
    const id = await createCommit(ctx, {
      tree: treeId,
      parents,
      author: { ...AUTHOR, timestamp: spec[i]!.ts },
      committer: { ...AUTHOR, timestamp: spec[i]!.ts },
      // index disambiguates so distinct nodes never collide to one oid
      message: `node-${i}`,
    });
    ids.push(id);
  }
  return ids;
};

/** Indices reachable from `i` (inclusive) — independent transitive-closure oracle. */
export const ancestorIndices = (spec: DagSpec, i: number): Set<number> => {
  const seen = new Set<number>([i]);
  const stack = [i];
  while (stack.length > 0) {
    const node = stack.pop()!;
    for (const parent of spec[node]!.parents) {
      if (!seen.has(parent)) {
        seen.add(parent);
        stack.push(parent);
      }
    }
  }
  return seen;
};

/** Best common ancestors of two node indices, computed via full ancestor sets. */
export const oracleBaseIndices = (spec: DagSpec, a: number, b: number): number[] => {
  const ancA = ancestorIndices(spec, a);
  const ancB = ancestorIndices(spec, b);
  const common = [...ancA].filter((x) => ancB.has(x));
  const closures = new Map(common.map((c) => [c, ancestorIndices(spec, c)]));
  return common.filter((x) => !common.some((y) => y !== x && closures.get(y)!.has(x)));
};

/**
 * Arbitrary over the three canonical subsection identities: undefined (plain
 * section, e.g. [s]), empty string (empty subsection, e.g. [s ""]), and a
 * short alphanumeric subsection name (e.g. [s "x"]). Used only in the
 * identity-isolation property; deliberately not mixed into arbSubsectionOrNone
 * to avoid poisoning existing surgery-preservation oracle queries.
 */
export const subsectionIdentity = (): fc.Arbitrary<string | undefined> =>
  fc.oneof(
    fc.constant(undefined),
    fc.constant(''),
    fc.string({
      unit: fc.integer({ min: 0x61, max: 0x7a }).map((cp) => String.fromCodePoint(cp)),
      minLength: 1,
      maxLength: 4,
    }),
  );

/**
 * Arbitrary over `(section, subsection)` header identities plus the dotted
 * name that addresses them in section ops: section from a safe pool ∪ ''
 * (empty section only with a subsection present), subsection from
 * {undefined, ''} ∪ subsectionName(). The dotted name mirrors git's raw
 * header reduction (section alone, or section + '.' + subsection).
 */
export const arbHeaderIdentity = (): fc.Arbitrary<{
  section: string;
  subsection: string | undefined;
  dottedName: string;
}> => {
  const arbSection = fc.constantFrom('s', 'remote', 'core', 'a', '');
  const arbSub = fc.oneof(
    fc.constant(undefined),
    fc.constant(''),
    subsectionName().filter((s) => s !== ''),
  );
  return fc
    .tuple(arbSection, arbSub)
    .filter(
      // empty section is only representable with a subsection present
      ([section, sub]) => !(section === '' && sub === undefined),
    )
    .map(([section, subsection]) => ({
      section,
      subsection,
      dottedName: subsection === undefined ? section : `${section}.${subsection}`,
    }));
};

/**
 * One changed-path classification for the would-overwrite property suite. The
 * kind decides how the property test materialises the path:
 * - `tracked-clean`    — an index entry whose working file matches (not dirty).
 * - `tracked-dirty`    — an index entry whose working file differs (a local change).
 * - `untracked-present`— no index entry, a working file present on disk.
 * - `absent`           — neither tracked nor present (the merge would create it).
 */
export type ChangedPathKind = 'tracked-clean' | 'tracked-dirty' | 'untracked-present' | 'absent';

export interface ChangedPathSpec {
  readonly path: FilePath;
  readonly kind: ChangedPathKind;
}

/**
 * Arbitrary over a changed-path set: distinct path names, each tagged with one
 * of the four would-overwrite classifications. Names are drawn from a small
 * lowercase pool so shrinking is legible; uniqueness keeps the materialised
 * scenario well-formed (one classification per path).
 */
export const changedPathSpecsArb = (): fc.Arbitrary<ReadonlyArray<ChangedPathSpec>> => {
  const arbName = fc
    .string({
      unit: fc.integer({ min: 0x61, max: 0x7a }).map((cp) => String.fromCodePoint(cp)),
      minLength: 1,
      maxLength: 6,
    })
    .filter((s) => s.length > 0);
  const arbKind = fc.constantFrom<ChangedPathKind>(
    'tracked-clean',
    'tracked-dirty',
    'untracked-present',
    'absent',
  );
  return fc
    .uniqueArray(fc.record({ name: arbName, kind: arbKind }), {
      selector: (e) => e.name,
      maxLength: 8,
    })
    .map((entries) => entries.map((e) => ({ path: e.name as FilePath, kind: e.kind })));
};

// ---------------------------------------------------------------------------
// `.git/shallow` line-grammar generators
// ---------------------------------------------------------------------------

/** A single 40-lowercase-hex-char shallow oid. */
export const arbShallowOid = (): fc.Arbitrary<ObjectId> => arbObjectId(40);

/** A set of 0–6 distinct shallow oids. */
export const arbShallowOidSet = (): fc.Arbitrary<ReadonlySet<ObjectId>> =>
  fc.uniqueArray(arbShallowOid(), { maxLength: 6 }).map((oids) => new Set(oids));

/**
 * Junk trailing an oid on its line: anything but LF, which the grammar
 * ignores past the 40-char prefix (git's "rest of the line" tolerance).
 */
const arbShallowLineJunk = (): fc.Arbitrary<string> =>
  fc.string({ maxLength: 8 }).filter((s) => !s.includes('\n'));

/**
 * One well-formed shallow-file line body (no LF): a 40-hex oid, optionally
 * uppercased, optionally followed by trailing junk after a space.
 */
const arbShallowFileLine = (): fc.Arbitrary<string> =>
  fc.tuple(arbShallowOid(), fc.boolean(), arbShallowLineJunk()).map(([oid, uppercase, junk]) => {
    const rendered = uppercase ? oid.toUpperCase() : oid;
    return junk.length === 0 ? rendered : `${rendered} ${junk}`;
  });

/**
 * A line whose 40-char oid prefix can never be all-hex: `k` hex chars
 * (k ∈ [0, 39]) followed by a non-hex character inside the prefix window,
 * then arbitrary LF-free rest. Placing the corruption at an arbitrary index —
 * not always index 0 — discriminates a mutated prefix length or a shortened
 * hex-run quantifier.
 */
export const arbNonHexShallowLine = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.integer({ min: 0, max: 39 }),
      arbShallowOid(),
      fc.string({ maxLength: 19 }).filter((s) => !s.includes('\n')),
    )
    .map(([k, oid, rest]) => `${oid.slice(0, k)}g${oid.slice(k + 1)}${rest}`);

/**
 * Arbitrary well-formed `.git/shallow` text: 0–20 LF-separated lines, each a
 * 40-hex oid (optionally uppercase, optionally with trailing junk), with an
 * optional trailing LF. Always parseable by `parseShallowFile` — the "safe
 * subset" the totality property draws from.
 */
export const arbShallowFileText = (): fc.Arbitrary<{
  readonly text: string;
  readonly lineCount: number;
}> =>
  fc
    .tuple(fc.array(arbShallowFileLine(), { maxLength: 20 }), fc.boolean())
    .map(([lines, trailingNewline]) => {
      if (lines.length === 0) return { text: '', lineCount: 0 };
      const joined = lines.join('\n');
      return { text: trailingNewline ? `${joined}\n` : joined, lineCount: lines.length };
    });

// ---------------------------------------------------------------------------
// Flat path-entry generators for tree-synthesis "iterative ≡ recursive"
// properties: a set of distinct, non-conflicting relative paths — no path is
// a prefix of another, so no name is ever required to be both a file and a
// directory in the same generated set.
// ---------------------------------------------------------------------------

const FLAT_PATH_SEGMENT_POOL = ['a', 'b', 'c', 'd'] as const;

const arbFlatPathSegments = (): fc.Arbitrary<ReadonlyArray<string>> =>
  fc.array(fc.constantFrom(...FLAT_PATH_SEGMENT_POOL), { minLength: 1, maxLength: 4 });

/** True when no path's segments are a strict prefix of another's. */
const noPathIsAPrefixOfAnother = (paths: ReadonlyArray<ReadonlyArray<string>>): boolean =>
  paths.every(
    (candidate, i) =>
      !paths.some(
        (other, j) =>
          i !== j &&
          other.length > candidate.length &&
          candidate.every((segment, k) => segment === other[k]),
      ),
  );

export interface FlatPathEntrySpec {
  readonly path: string;
  readonly content: string;
}

/**
 * A set of 1–10 distinct relative paths (1–4 segments each, drawn from a
 * 4-letter pool) with no path a prefix of another, each paired with unique
 * blob content. Every generated set is a well-formed flat index/leaf list —
 * each path can become either a FILE or a DIRECTORY entry without
 * contradiction — feeding the tree-synthesis `iterative ≡ recursive`
 * properties (`synthesizeTreeFromIndex`, `writeNestedTree`).
 */
export const flatPathEntrySpecsArb = (): fc.Arbitrary<ReadonlyArray<FlatPathEntrySpec>> =>
  fc
    .uniqueArray(arbFlatPathSegments(), {
      selector: (segments) => segments.join('/'),
      minLength: 1,
      maxLength: 10,
    })
    .filter(noPathIsAPrefixOfAnother)
    .map((pathSegmentsList) =>
      pathSegmentsList.map((segments, i) => ({ path: segments.join('/'), content: `c${i}` })),
    );

// ---------------------------------------------------------------------------
// Tree-shape generator for walkTree's "iterative ≡ recursive" property:
// varying breadth and depth, a mix of blob / tree / gitlink entries, and a
// forced shared-subtree case (two sibling entries whose subtree content is
// byte-identical, so content-addressing gives them the SAME oid) — the case
// that most directly exercises that the cycle guard's ancestry is scoped to
// the current descent path, not a global "seen this oid before" set.
// ---------------------------------------------------------------------------

export type TreeShapeEntry =
  | { readonly kind: 'blob'; readonly name: string; readonly content: string }
  | { readonly kind: 'gitlink'; readonly name: string }
  | {
      readonly kind: 'tree';
      readonly name: string;
      readonly children: ReadonlyArray<TreeShapeEntry>;
    };

const TREE_SHAPE_NAME_POOL = ['a', 'b', 'c', 'd', 'e'] as const;
const TREE_SHAPE_MAX_DEPTH = 3;
const TREE_SHAPE_MAX_BREADTH = 3;

const arbTreeShapeName = (): fc.Arbitrary<string> => fc.constantFrom(...TREE_SHAPE_NAME_POOL);

const arbLeafEntry = (name: string): fc.Arbitrary<TreeShapeEntry> =>
  fc.oneof(
    fc.string({ maxLength: 6 }).map((content): TreeShapeEntry => ({ kind: 'blob', name, content })),
    fc.constant<TreeShapeEntry>({ kind: 'gitlink', name }),
  );

const arbTreeShapeEntry = (
  name: string,
  depthRemaining: number,
  maxBreadth: number,
): fc.Arbitrary<TreeShapeEntry> =>
  depthRemaining <= 0
    ? arbLeafEntry(name)
    : fc.oneof(
        { weight: 2, arbitrary: arbLeafEntry(name) },
        {
          weight: 1,
          arbitrary: arbTreeShapeChildren(depthRemaining - 1, maxBreadth).map(
            (children): TreeShapeEntry => ({ kind: 'tree', name, children }),
          ),
        },
      );

/**
 * Recursive tree-shape generator, depth-bounded via an explicit countdown
 * (not a self-referencing recursive arbitrary, so the depth bound is exact
 * rather than size-driven). Entry names within one level are forced unique —
 * a real git tree can never hold two entries with the same name — by drawing
 * without replacement from the name pool, then folding one dependent
 * per-name arbitrary at a time (`.chain`) rather than a variadic
 * `fc.tuple`, since the per-position arbitraries are built at runtime from a
 * variable-length name list.
 */
function arbTreeShapeChildren(
  depthRemaining: number,
  maxBreadth: number,
): fc.Arbitrary<ReadonlyArray<TreeShapeEntry>> {
  return fc
    .uniqueArray(arbTreeShapeName(), { minLength: 0, maxLength: maxBreadth })
    .chain((names) =>
      names.reduce<fc.Arbitrary<TreeShapeEntry[]>>(
        (acc, name) =>
          acc.chain((built) =>
            arbTreeShapeEntry(name, depthRemaining, maxBreadth).map((entry) => [...built, entry]),
          ),
        fc.constant([]),
      ),
    );
}

/** Clone the first `tree` child under a fresh name, forcing a shared oid via content-addressing. */
const forceSharedSubtree = (
  children: ReadonlyArray<TreeShapeEntry>,
): ReadonlyArray<TreeShapeEntry> => {
  const firstTree = children.find(
    (c): c is Extract<TreeShapeEntry, { kind: 'tree' }> => c.kind === 'tree',
  );
  if (firstTree === undefined) return children;
  const usedNames = new Set(children.map((c) => c.name));
  const cloneName = TREE_SHAPE_NAME_POOL.find((n) => !usedNames.has(n));
  if (cloneName === undefined) return children;
  return [...children, { ...firstTree, name: cloneName }];
};

export const treeShapeArb = (): fc.Arbitrary<ReadonlyArray<TreeShapeEntry>> =>
  arbTreeShapeChildren(TREE_SHAPE_MAX_DEPTH, TREE_SHAPE_MAX_BREADTH).map(forceSharedSubtree);

// ---------------------------------------------------------------------------
// Working-tree shape generator for walkWorkingTree's "iterative ≡ recursive"
// property: files, directories, a symlink-to-directory leaf, a non-file
// non-symlink "phantom" leaf (only constructible via a hostile-readdir
// wrapper — the memory adapter itself never produces one), and an optional
// `.git` marker (directory or regular file) per directory level — including
// the root — so the embedded-repo gate and the root's own `.git` are both
// generically exercised alongside ordinary shapes.
// ---------------------------------------------------------------------------

export type WorkingTreeDotGitMarker = 'none' | 'directory' | 'file';

export type WorkingTreeShapeEntry =
  | { readonly kind: 'file'; readonly name: string; readonly content: string }
  | { readonly kind: 'symlinkToDir'; readonly name: string }
  | { readonly kind: 'phantom'; readonly name: string }
  | {
      readonly kind: 'dir';
      readonly name: string;
      readonly dotGit: WorkingTreeDotGitMarker;
      readonly children: ReadonlyArray<WorkingTreeShapeEntry>;
    };

export interface WorkingTreeShape {
  readonly rootDotGit: WorkingTreeDotGitMarker;
  readonly entries: ReadonlyArray<WorkingTreeShapeEntry>;
}

const WORKING_TREE_SHAPE_NAME_POOL = ['a', 'b', 'c', 'd'] as const;
const WORKING_TREE_SHAPE_MAX_DEPTH = 3;
const WORKING_TREE_SHAPE_MAX_BREADTH = 3;

const arbDotGitMarker = (): fc.Arbitrary<WorkingTreeDotGitMarker> =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constant<WorkingTreeDotGitMarker>('none') },
    { weight: 1, arbitrary: fc.constant<WorkingTreeDotGitMarker>('directory') },
    { weight: 1, arbitrary: fc.constant<WorkingTreeDotGitMarker>('file') },
  );

type WorkingTreeLeafEntry = Extract<
  WorkingTreeShapeEntry,
  { readonly kind: 'file' | 'symlinkToDir' | 'phantom' }
>;

const arbWorkingTreeLeaf = (name: string): fc.Arbitrary<WorkingTreeLeafEntry> =>
  fc.oneof(
    {
      weight: 3,
      arbitrary: fc
        .string({ maxLength: 6 })
        .map((content): WorkingTreeLeafEntry => ({ kind: 'file', name, content })),
    },
    { weight: 1, arbitrary: fc.constant<WorkingTreeLeafEntry>({ kind: 'symlinkToDir', name }) },
    { weight: 1, arbitrary: fc.constant<WorkingTreeLeafEntry>({ kind: 'phantom', name }) },
  );

const arbWorkingTreeEntry = (
  name: string,
  depthRemaining: number,
): fc.Arbitrary<WorkingTreeShapeEntry> =>
  depthRemaining <= 0
    ? arbWorkingTreeLeaf(name)
    : fc.oneof(
        { weight: 2, arbitrary: arbWorkingTreeLeaf(name) },
        {
          weight: 1,
          arbitrary: fc
            .tuple(arbDotGitMarker(), arbWorkingTreeShapeChildren(depthRemaining - 1))
            .map(
              ([dotGit, children]): WorkingTreeShapeEntry => ({
                kind: 'dir',
                name,
                dotGit,
                children,
              }),
            ),
        },
      );

/**
 * Recursive shape-children generator, depth-bounded via an explicit
 * countdown. Entry names within one directory are forced unique — drawing
 * without replacement from the name pool, then folding one dependent
 * per-name arbitrary at a time (`.chain`) rather than a variadic `fc.tuple`,
 * since the per-position arbitraries are built at runtime from a
 * variable-length name list — mirroring `arbTreeShapeChildren` above.
 */
function arbWorkingTreeShapeChildren(
  depthRemaining: number,
): fc.Arbitrary<ReadonlyArray<WorkingTreeShapeEntry>> {
  return fc
    .uniqueArray(fc.constantFrom(...WORKING_TREE_SHAPE_NAME_POOL), {
      minLength: 0,
      maxLength: WORKING_TREE_SHAPE_MAX_BREADTH,
    })
    .chain((names) =>
      names.reduce<fc.Arbitrary<WorkingTreeShapeEntry[]>>(
        (acc, name) =>
          acc.chain((built) =>
            arbWorkingTreeEntry(name, depthRemaining).map((entry) => [...built, entry]),
          ),
        fc.constant([]),
      ),
    );
}

export const workingTreeShapeArb = (): fc.Arbitrary<WorkingTreeShape> =>
  fc
    .tuple(arbDotGitMarker(), arbWorkingTreeShapeChildren(WORKING_TREE_SHAPE_MAX_DEPTH))
    .map(([rootDotGit, entries]) => ({ rootDotGit, entries }));

/**
 * An `ignore` predicate profile: which basenames the predicate drops when
 * seen as a directory, and which it drops when seen as a file/leaf — drawn
 * from the same name pool `workingTreeShapeArb` uses, so a run's predicate
 * has a real chance of matching entries the same run generated.
 */
export interface WorkingTreeIgnoreProfile {
  readonly ignoredDirNames: ReadonlySet<string>;
  readonly ignoredFileNames: ReadonlySet<string>;
}

export const workingTreeIgnoreProfileArb = (): fc.Arbitrary<WorkingTreeIgnoreProfile> =>
  fc
    .tuple(
      fc.subarray([...WORKING_TREE_SHAPE_NAME_POOL]),
      fc.subarray([...WORKING_TREE_SHAPE_NAME_POOL]),
    )
    .map(([ignoredDirs, ignoredFiles]) => ({
      ignoredDirNames: new Set(ignoredDirs),
      ignoredFileNames: new Set(ignoredFiles),
    }));
