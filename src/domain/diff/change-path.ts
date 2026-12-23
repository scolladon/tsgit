import type { FilePath } from '../objects/index.js';
import type { DiffChange } from './diff-change.js';

/** Primary path key per variant (used for byte-order sort of TreeDiff.changes). */
export function primaryPath(change: DiffChange): FilePath {
  switch (change.type) {
    case 'add':
      return change.newPath;
    case 'delete':
      return change.oldPath;
    case 'rename':
    case 'copy':
      return change.newPath;
    // Stryker disable next-line ConditionalExpression: equivalent — empty 'modify' case falls through to 'type-change', which also returns change.path
    case 'modify':
      return change.path;
    case 'type-change':
      return change.path;
  }
}

/** The change with every path it names passed through `rename`. */
export function mapChangePaths(
  change: DiffChange,
  rename: (path: FilePath) => FilePath,
): DiffChange {
  switch (change.type) {
    case 'add':
      return { ...change, newPath: rename(change.newPath) };
    case 'delete':
      return { ...change, oldPath: rename(change.oldPath) };
    case 'rename':
    case 'copy':
      return { ...change, oldPath: rename(change.oldPath), newPath: rename(change.newPath) };
    case 'modify':
    case 'type-change':
      return { ...change, path: rename(change.path) };
  }
}
