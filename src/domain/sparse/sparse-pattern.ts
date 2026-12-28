import type { FilePath } from '../objects/object-id.js';
import type { GlobMatcher } from '../pathspec/index.js';

/** A single non-cone pattern, parsed and compiled. */
export interface SparseRule {
  /** Original line, for `list` output. */
  readonly source: string;
  /** True when the line started with `!` (negation). */
  readonly negated: boolean;
  /** True for a trailing-`/` line: the rule decides directories only. */
  readonly directoryOnly: boolean;
  /** Compiled glob matcher — see `compileSparseRule`. */
  readonly matcher: GlobMatcher;
}

/**
 * A parsed sparse-checkout pattern set — a `cone` | `no-cone` discriminated
 * union.
 */
export type SparseSpec =
  | {
      readonly mode: 'cone';
      /** Fully-included directories — every descendant file is in the set. */
      readonly recursive: ReadonlySet<string>;
      /** Navigable-only directories — only their direct files are in the set. */
      readonly parents: ReadonlySet<string>;
      /** The file's last root line is the one that includes everything: no directory limits the cone. */
      readonly full?: true;
    }
  | {
      readonly mode: 'no-cone';
      readonly rules: ReadonlyArray<SparseRule>;
    };

/** How a sparse matcher compares paths. */
export interface SparseMatchOptions {
  /** `core.ignorecase`: ASCII letters match case-insensitively, as git's path comparison does. */
  readonly ignoreCase?: boolean;
}

/**
 * What stands at a judged path. A directory-only rule judges only a directory;
 * an index entry is a file unless the caller knows better — a gitlink whose
 * work-tree directory exists is a directory, as git reads it from the work tree.
 */
export type SparseEntryKind = 'file' | 'directory';

/** `true` ⇒ the path is in the sparse set (materialise it). */
export type SparseMatcher = (path: FilePath, kind?: SparseEntryKind) => boolean;
