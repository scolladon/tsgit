# `walkSubmodules`

`AsyncIterable<SubmoduleEntry>` walker. Iterate without materialising the full list — useful for early-stop / bounded-depth descent.

## Signature

```ts
repo.primitives.walkSubmodules(options?: WalkSubmodulesOptions): AsyncIterable<SubmoduleEntry>;

interface WalkSubmodulesOptions {
  readonly ref?: RefName | ObjectId;  // tree-ish; default 'HEAD'
  readonly recursive?: boolean;
  readonly maxDepth?: number;         // default MAX_SUBMODULE_DEPTH
}
```

## Behaviour

Same as the [`submodule.list`](../commands/submodule.md) command — same name validation, same CVE hardening, same join with `.gitmodules` — but yields one entry at a time so the consumer can stop early. One difference: `recursive: true` descends into every locally available submodule, where `submodule.list` descends, as `git submodule status --recursive` does, only into an active, checked-out one.

A name that several sections of `.gitmodules` share gives one row, and a path belongs to the name that took it last: see [`submodule.list`](../commands/submodule.md).

An entry's `name`, `url` and `branch` hold a [raw byte escape](../commands/log.md#commit-text) for each byte of `.gitmodules` that is not UTF-8. `path` shows U+FFFD there.

A recursive walk needs the git directory of each submodule, which is named after it. Where a file name can hold the byte (Linux and other POSIX hosts, the memory adapter), a submodule with such a name is descended into as any other. On a host whose file names cannot hold the byte (macOS, Windows, the browser), a checked-out one throws `UNSUPPORTED_OPERATION`; one that is not checked out yields its entry and no children.

A recursive descent's local-availability skip (uninitialised, missing-commit,
cycle-detected, and depth-capped submodules yield their own entry but no
children) does **not** cover a hostile gitlink path: the gitlink entry's own
tree path is checked against git's index-entry name rules *before* the
local-availability probe runs, so `recursive: true` over a tree containing one
throws `INVALID_INDEX_ENTRY` rather than silently skipping — whether or not
that submodule happens to be initialised locally.

## Throws

- `INVALID_INDEX_ENTRY` — a gitlink entry's own tree path fails git's own
  index-entry name rules (absolute path; `.`, `..`, or empty segment;
  `.git`/`.gitmodules` alias). Checked at every level of a recursive descent,
  ahead of the local-availability probe.
- `UNSUPPORTED_OPERATION` — a recursive walk met a checked-out submodule whose
  name holds a raw byte escape, on a host whose file names cannot hold the byte.

## Example

```ts
// Stop at the first nested submodule
for await (const entry of repo.primitives.walkSubmodules({ recursive: true })) {
  if (entry.depth >= 2) {
    console.log('first nested:', entry.path);
    break;
  }
}
```

## See also

- Tier-1: [`submodule.list`](../commands/submodule.md)
- Related primitives: [`readObject`](read-object.md), [`walkTree`](walk-tree.md)
- Rulings: [R-083](../../RULINGS.md), [R-085](../../RULINGS.md)
