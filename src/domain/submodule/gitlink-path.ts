/**
 * Relative-path algebra of a submodule's two pointers: the `.git` file of its working tree
 * and the `core.worktree` of its repository.
 */

const commonPrefixLength = (from: ReadonlyArray<string>, to: ReadonlyArray<string>): number => {
  let length = 0;
  // Stryker disable next-line LogicalOperator,EqualityOperator: equivalent — an index at either array's length reads undefined on that side, and undefined equals only an undefined past the other end, so every loosened bound stops at the same length
  while (length < from.length && length < to.length && from[length] === to[length]) length++;
  return length;
};

const UP = '../';
const HERE = './';

/**
 * git's `relative_path`: from a directory up to the deepest ancestor it shares with the
 * target, then down to it. An ancestor ends in the `/` of the last step up, and the directory
 * itself is `./`. Both inputs are absolute and normalised, so a split on `/` yields exact
 * segments.
 */
export const relativePathBetween = (fromDirectory: string, toPath: string): string => {
  const from = fromDirectory.split('/');
  const to = toPath.split('/');
  const shared = commonPrefixLength(from, to);
  const climb = UP.repeat(from.length - shared);
  return `${climb}${to.slice(shared).join('/')}` || HERE;
};
