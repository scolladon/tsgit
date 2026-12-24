# `createCommit`

Build a commit object from tree id + parents + author/committer + message, write it, return its `ObjectId`. Does **not** update any ref — pair with [`updateRef`](update-ref.md) for the ref move.

## Signature

```ts
repo.primitives.createCommit(input: CreateCommitInput): Promise<ObjectId>;

interface CreateCommitInput {
  readonly tree: ObjectId;
  readonly parents: ReadonlyArray<ObjectId>;
  readonly author: AuthorIdentity;
  readonly committer: AuthorIdentity;
  readonly message: string;
}
```

## Behaviour

- **Text repair:** names, emails, message and extra header values are stored as UTF-8. Each byte git's commit writer rejects is written as its Latin-1 character: `e9` is stored as `c3 a9`. The 66 Unicode non-characters are rejected too, byte by byte. `U+FFFD` is kept. The signature and the header keys are not touched.
- **Input:** a [raw byte escape](../commands/log.md#commit-text) stands for its byte, so it is repaired the same way. A lone surrogate outside `U+DC80` to `U+DCFF` spells no byte and is written as `U+FFFD`.
- **Warning:** when a commit is repaired, git's warning goes to `logger.warn`, once per commit, when a logger is set:

```text
Warning: commit message did not conform to UTF-8.
You may want to amend it after fixing the message, or set the config
variable i18n.commitEncoding to the encoding your project uses.
```

- **No repair elsewhere:** [`writeObject`](write-object.md) writes the object it is given.

## Example

```ts
const tree = await repo.primitives.writeTree(entries);
const commitId = await repo.primitives.createCommit({
  tree,
  parents: [await repo.primitives.resolveRef('HEAD')],
  author: { name: 'A', email: 'a@b', timestamp: 0, timezoneOffset: '+0000' },
  committer: { name: 'A', email: 'a@b', timestamp: 0, timezoneOffset: '+0000' },
  message: 'compose',
});
await repo.primitives.updateRef('refs/heads/main', commitId);
```

## See also

- Tier-1: [`commit`](../commands/commit.md), [`merge`](../commands/merge.md)
- Related primitives: [`writeTree`](write-tree.md), [`writeObject`](write-object.md), [`updateRef`](update-ref.md)
