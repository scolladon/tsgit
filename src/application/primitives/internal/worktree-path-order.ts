import { comparePaths } from '../../../domain/diff/path-compare.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { asciiLower } from '../../../domain/pretty/ascii.js';

/** How git compares two worktree paths: by byte, the ASCII case folded under `core.ignoreCase`. */
export interface WorktreePathOrder {
  readonly compare: (left: string, right: string) => number;
}

const orderBy = (fold: (path: string) => string): WorktreePathOrder => ({
  compare: (left, right) => comparePaths(fold(left) as FilePath, fold(right) as FilePath),
});

const EXACT = orderBy((path) => path);
const FOLDED = orderBy(asciiLower);

export const worktreePathOrderOf = (core: {
  readonly ignoreCase?: boolean | undefined;
}): WorktreePathOrder => (core.ignoreCase === true ? FOLDED : EXACT);
