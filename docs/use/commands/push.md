# `push`

Push refs and objects to a remote. Supports `<src>:<dst>` refspecs, force (`+<src>:<dst>` or `force: true`), force-with-lease (`'auto'` or explicit oid), delete refspecs (`:<dst>`), and the matching refspec (`:` / `+:`).

## Signature

```ts
repo.push(opts?: PushOptions): Promise<PushResult>;

interface PushOptions {
  readonly remote?: string;                    // default: resolved push-remote chain — see Behaviour
  readonly refspecs?: ReadonlyArray<string>;
  readonly force?: boolean;
  readonly forceWithLease?: ObjectId | 'auto';
  readonly forceIfIncludes?: boolean;
  readonly noVerify?: boolean;
  readonly signed?: 'yes' | 'no' | 'if-asked';
  readonly atomic?: boolean;
}

interface PushResult {
  readonly pushedRefs: ReadonlyArray<PushedRef>;
}

interface PushedRef {
  readonly name: RefName;
  readonly oldId: ObjectId;
  readonly newId: ObjectId;
  readonly status: 'ok' | 'rejected';
  readonly rejection?: PushRejection; // set exactly when rejected
  readonly reason?: string;           // server's `ng <reason>` text when rejection is 'remote'
  readonly forcedUpdate?: boolean;    // the receiver's `report-status-v2` `option forced-update`
}

type PushRejection =
  | 'non-fast-forward' // git's `[rejected] (non-fast-forward)`
  | 'needs-force'      // either end is not a commit: `(needs force)`
  | 'fetch-first'      // the advertised end is not held locally: `(fetch first)`
  | 'already-exists'   // a `refs/tags/` destination the remote already has: `(already exists)`
  | 'stale-info'       // a `forceWithLease` the remote no longer holds: `(stale info)`
  | 'remote-ref-updated' // `forceIfIncludes`: the tracking tip was never integrated: `(remote ref updated since checkout)`
  | 'remote-ref-not-deletable' // a delete the server cannot take: `(remote does not support deleting refs)`
  | 'atomic-push-failed' // held back by another ref's rejection in an atomic push: `(atomic push failed)`
  | 'remote';          // the receiving end's `ng` line
```

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `remote` | `string` | resolved chain | Remote name. Resolved as `branch.<current>.pushRemote` → `remote.pushDefault` → `branch.<current>.remote` → the sole configured remote → `'origin'`; an explicit value always wins. Detached HEAD skips both `branch.<current>.*` rungs. See Behaviour. |
| `refspecs` | `ReadonlyArray<string>` | derived from `push.default` | Explicit `<src>:<dst>`, `+<src>:<dst>`, `:<dst>`, or short-form (`main`). `HEAD` permitted as source. The bare `:` pushes every local branch the peer also has under `refs/heads/` (tags never); `+:` forces those. They may sit beside explicit refspecs, which are resolved first and claim their destinations, so a claimed branch is not also matched. Bypasses `push.default` entirely when given. See Behaviour. |
| `force` | `boolean` | `false` | Override every client-side rejection (see Behaviour) for all refspecs in this call. |
| `forceWithLease` | `ObjectId \| 'auto'` | (none) | `'auto'` reads `refs/remotes/<remote>/<branch>` as the lease — a destination that is no branch, or that nothing tracks, is expected absent, so a remote holding it rejects it as `'stale-info'`; explicit `ObjectId` accepts a caller-supplied expected oid. A ref the remote no longer holds at that value is rejected as `'stale-info'` (see Behaviour). |
| `forceIfIncludes` | `boolean` | `push.useForceIfIncludes`, else `false` | git's `--force-if-includes`. Only with `forceWithLease: 'auto'` and an existing remote-tracking ref: a lease that holds still rejects the ref as `'remote-ref-updated'` unless the tracking tip appears in, or is an ancestor of a commit in, the local ref's reflog (walked newest first, stopping after the first entry older than the tracking ref's latest reflog entry). `force` overrides it. |
| `noVerify` | `boolean` | `false` | Skip the `pre-push` hook. |
| `atomic` | `boolean` | `false` | All refs or none (git's `--atomic`): the only push that requests the server's `atomic` capability. Throws `ATOMIC_PUSH_UNSUPPORTED` when the server does not advertise it. |
| `signed` | `'yes' \| 'no' \| 'if-asked'` | `push.gpgSign` | Send a signed push certificate (git's `--signed`). `'yes'` always signs and throws `SIGNED_PUSH_UNSUPPORTED` when the server does not advertise the `push-cert` capability; `'if-asked'` signs only when the server advertises it, else pushes unsigned; `'no'` never signs. Requires a signing program via the command runner. |

## Behaviour

- **Remote selection.** In precedence order: the explicit `remote` option, `branch.<current>.pushRemote`, `remote.pushDefault`, `branch.<current>.remote`, the sole configured remote (only when exactly one `remote.*` block exists), then `'origin'`. A detached HEAD skips both `branch.<current>.*` rungs.
- **`push.default` mode.** When `refspecs` isn't given, the pushed refspec is derived from `push.default` (git's own default, and this library's, is `simple`; `tracking` is a deprecated alias for `upstream`):
  - `nothing` — always refuses (`PUSH_DEFAULT_NOTHING`), before the remote is contacted.
  - `current` — pushes the current branch to a same-named branch on the remote (`refs/heads/<current>:refs/heads/<current>`); refuses (`PUSH_DETACHED_NO_REFSPEC`) on a detached HEAD.
  - `upstream` — refuses (`PUSH_REMOTE_NOT_UPSTREAM`) when the resolved push remote isn't the branch's fetch remote (a triangular workflow); otherwise refuses (`NO_UPSTREAM_CONFIGURED`) when no upstream is configured; otherwise pushes to the branch's configured upstream (`branch.<current>.merge`).
  - `simple` (the default) — same as `upstream`, but on a triangular remote it behaves like `current` instead (no upstream required), and on a non-triangular remote it additionally refuses (`PUSH_UPSTREAM_NAME_MISMATCH`) when the upstream's branch name differs from the current branch's.
  - `matching` — pushes every local branch the remote already advertises under `refs/heads/`; a local branch the remote doesn't carry is simply not pushed. Works on a detached HEAD. Also selected by `:` / `+:` in `refspecs`.

  An explicit `refspecs` option bypasses `push.default` entirely — none of the mode logic above runs. The one exception is validation: an unrecognized `push.default` value still refuses (`INVALID_PUSH_DEFAULT`) even when `refspecs` is given, since that check runs eagerly on every `push` call before the remote or refspec is resolved.
- **Per-ref rejections.** Each ref is judged before anything is sent, as git's `set_ref_status_for_push` does, in this order: a `forceWithLease` the remote no longer holds → `'stale-info'` (deletes included; nothing else is measured); under `forceIfIncludes`, an automatic lease that holds but whose tracking tip the local reflog never integrated → `'remote-ref-updated'`; a delete or a new ref is not judged further; a `refs/tags/` destination the remote already has → `'already-exists'` (no object is looked up); an advertised value not held locally → `'fetch-first'`; either end not a commit → `'needs-force'`; the new value not descending from the advertised one → `'non-fast-forward'`. `force` or a `+` refspec overrides every verdict, a stale lease included; a matching `forceWithLease` overrides the others. A delete sent to a server that does not advertise `delete-refs` → `'remote-ref-not-deletable'`. A rejected ref does not stop the push: the other refs are sent, the rejected ref's new value still feeds the pack, and every ref's outcome comes back in `pushedRefs`. When every ref is rejected nothing is sent. The `pre-push` hook still runs, and its stdin omits only the non-fast-forward, stale and remote-updated refs. A ref already at the advertised value is up to date and is neither judged nor checked against a lease.
- **Ref order.** Refs are judged, fed to the `pre-push` hook and returned in `pushedRefs` in git's remote-ref order: the refs the remote advertised, in advertisement order, then the refs the push creates, in refspec order.
- **Atomic pushes.** With `atomic: true`, any ref rejected before sending fails every other ref as `'atomic-push-failed'` and nothing is sent; `ctx.logger.error` receives git's `atomic push failed for ref <ref>. status: <n>` for the first rejected ref. The server then applies the sent refs in one transaction. Without it, the server applies each ref on its own.
- **Local remote-tracking refresh.** Each accepted or already up-to-date ref updates the local ref `remote.<name>.fetch` maps it onto (`refs/remotes/<remote>/<branch>` under the default refspec, nothing when no refspec maps it), reflogged `update by push`; an accepted delete deletes it. An automatic `forceWithLease` reads its expectation through the same mapping.
- **`report-status-v2`.** Push asks for `report-status-v2` whenever the server offers it, as git does. A receiver's `proc-receive` hook (the AGit `refs/for/<branch>` flow) may answer one command with `option` lines naming the refs it really stored: each becomes its own `PushedRef`, under the reported name and ids (an id the receiver does not restate is the pushed one), with `forcedUpdate` when the receiver says so, and each updates its own tracking ref.
- **Hooks (Node only):** `pre-push` runs with git's canonical `<local-ref> <local-oid> <remote-ref> <remote-oid>` stdin. It runs on every push that gets past ref matching, with an empty stdin when nothing moves (unless `noVerify`); it does not run when a source or destination refspec is refused.

## Examples

```ts
// Default: push current branch to origin
await repo.push();

// Explicit refspec
await repo.push({ remote: 'origin', refspecs: ['refs/heads/main:refs/heads/main'] });

// Force-with-lease against cached remote-tracking ref
await repo.push({ forceWithLease: 'auto' });

// Delete a remote ref
await repo.push({ refspecs: [':refs/heads/feature/x'] });

// Per-refspec inspection
const result = await repo.push({ refspecs: ['main', 'feature/y'] });
for (const r of result.pushedRefs) {
  console.log(r.name, r.status, r.rejection ?? '', r.reason ?? '');
}
```

## Throws

- `PUSH_REJECTED` — `forceWithLease` mismatch, or the receiving end reported `unpack <error>`. A per-ref `ng` does not throw: it surfaces as `pushedRefs[i].rejection === 'remote'`.
- `COMMIT_PARSE_FAILED` — the fast-forward check, in a repository with no commit-graph, reached a parent that fails to parse (git exits 128 there). With a commit-graph git's depth-first reach logs the parent's line and skips it instead.
- `HOOK_FAILED` — `pre-push` returned non-zero exit (when hooks are enabled), also when nothing would be sent; tracking refs stay untouched.
- `INVALID_URL` — malformed remote URL; HTTP: failed SSRF validation; SSH/scp: a control character, or the host/path begins with `-` (argv-injection guard).
- `ADAPTER_UNAVAILABLE` — an `ssh://`/scp-like remote given to a runtime with no `SshTransport` wired (Browser, Memory).
- `NETWORK_ERROR` — transport failure (SSH surfaces the `ssh` child's exit code).
- `PUSH_OBJECT_FORMAT_UNSUPPORTED` — the receiving end's advertised hash algorithm differs from this repository's own; carries `{ local, remote }`. Push has no v2 wire form, so the value comes from the v1 advertisement. Nothing is sent.
- `UNSUPPORTED_OBJECT_FORMAT` — the receiving end advertised a value outside the closed `sha1`/`sha256` set. Distinct from the mismatch above: an algorithm tsgit does not implement is a different condition from a known one that simply differs, and git words them differently.
- `REMOTE_NOT_CONFIGURED` — `remote` is not in `.git/config`.
- `CONFIG_MISSING_VALUE` — `remote.<name>.pushurl` or `remote.<name>.url` is present but valueless (git NULL); carries `{ key, source, line }`. Push resolves `pushUrl ?? url`, and refuses on whichever is valueless before that fallback substitutes. Distinct from the absent case (`REMOTE_NOT_CONFIGURED`).
- `INVALID_PUSH_DEFAULT` — `push.default` is set to a value other than `nothing`, `current`, `upstream`, `simple`, `matching`, or the `tracking` alias; carries `{ value, source, line }`. Checked eagerly before the remote or refspec is resolved, even when `refspecs` is given explicitly.
- `CONFIG_BAD_BOOLEAN_LITERAL` — `push.gpgSign` holds a value git's boolean grammar refuses; carries `{ key, source, value }`. Checked in the same eager pass as `INVALID_PUSH_DEFAULT`: when both `push.default` and `push.gpgSign` are malformed, the one on the lower config-file line is reported, regardless of which key it is.
- `REFSPEC_INVALID` — any configured `remote.<name>.fetch` / `remote.<name>.push` value fails git's own `parse_refspec`, **whatever remote you are pushing to**: git builds its whole remote table before the command runs any logic of its own, so one unusable value elsewhere in the config refuses the push. Carries `{ value, reason }`. The per-key grading is described on [`remote`](remote.md#throws).
- `PUSH_DEFAULT_NOTHING` — `push.default` is `nothing` and no explicit `refspecs` were given.
- `PUSH_DETACHED_NO_REFSPEC` — `push.default` is `current`, `upstream`, or `simple` (including the default), HEAD is detached, and no explicit `refspecs` were given.
- `NO_UPSTREAM_CONFIGURED` — `push.default` is `upstream` or `simple`, the remote isn't triangular, and `branch.<current>.merge` isn't configured. Carries `{ branch }`.
- `PUSH_REMOTE_NOT_UPSTREAM` — `push.default` is `upstream` and the resolved push remote isn't the branch's fetch remote (a triangular workflow). Carries `{ remote, branch }`.
- `PUSH_UPSTREAM_NAME_MISMATCH` — `push.default` is `simple`, the remote isn't triangular, and the configured upstream's branch name differs from the current branch's. Carries `{ branch, upstream }`.
- `ATOMIC_PUSH_UNSUPPORTED` — `atomic: true` but the server does not advertise the `atomic` capability. Thrown after the `pre-push` hook, even when every ref is up to date; nothing is sent.
- `PUSH_SRC_REFSPEC_UNMATCHED` — a push source matched no single local ref; carries `{ url, unmatched: [{ src, reason: 'ambiguous' | 'no-match' }] }`. Every written source (explicit refspecs and the default `current`/`simple`/`upstream` source) is checked before connecting; a ref one level below `refs/` (`refs/stash`) is no candidate, nor is a symref that resolves to no ref within git's depth (dangling, looping or too deep). A source that falls back to such a symref logs git's `ignoring dangling symref <ref>` warning through `ctx.logger.warn`, once per refspec. Nothing is sent and no hook runs. A missing source is refused with this code, not `REF_NOT_FOUND`.
- `PUSH_NO_REFS_IN_COMMON` — a matching push (`push.default` is `matching`, or `:` / `+:` is the only refspec) and the peer advertises no ref; carries `{ url }`. Thrown after the `pre-push` hook (a failing hook wins), also under `noVerify`, before the hash-algorithm, `signed` and `atomic` gates.
- `PUSH_REFSPEC_UNMATCHED` — a push destination matched no single remote ref (explicit and default-push destinations alike; source errors take precedence, so only `PUSH_SRC_REFSPEC_UNMATCHED` is thrown when both fail). For a delete refspec: A full `refs/` destination the remote does not advertise is still sent, as git sends it; a short one (`:nope`) is matched against the remote's refs the way git's `count_refspec_match` does (`:t1` deletes the remote's `refs/tags/t1`), and when none or several match, each is logged through `ctx.logger.error` and nothing is sent — no hook, no request.
- `SIGNED_PUSH_UNSUPPORTED` — `signed: 'yes'` but the server does not advertise the `push-cert` capability. Thrown after the `pre-push` hook, even when every ref is up to date. Nothing is sent. (`'if-asked'` falls back to an unsigned push instead of throwing.)
- `SIGNING_FAILED` — the push certificate could not be signed (signing program failed or unavailable, e.g. off-node).

## See also

- Primitives: [`computeClosure`](../primitives/internals.md#computeclosure), [`buildPack`](../primitives/internals.md#buildpack)
- Related commands: [`fetch`](fetch.md), [`branch`](branch.md), [`tag`](tag.md)
- ADRs: [013](../../adr/013-push-pack-encoding.md), [014](../../adr/014-push-refspec-scope.md), [015](../../adr/015-push-force-with-lease.md), [016](../../adr/016-push-atomic-tx.md), [434](../../adr/434-git-service-session-transport-seam.md), [437](../../adr/437-browser-inert-via-absent-ssh-capability.md), [438](../../adr/438-ssh-refusal-error-taxonomy.md), [440](../../adr/440-parse-remote-url-ssh-scp-ssrf-boundary.md), [442](../../adr/442-reuse-command-runner-for-signing.md), [444](../../adr/444-signed-push-in-scope-v1.md), [447](../../adr/447-off-node-signing-hard-refuse.md), [456](../../adr/456-branch-remote-resolution-primitives.md), [458](../../adr/458-push-remote-and-push-default-canonical-git.md), [627](../../adr/627-boolean-config-values-are-refused-as-git-refuses-them.md), [942](../../adr/942-push-reports-client-side-rejections-per-ref.md), [1308](../../adr/1308-a-push-source-refusal-is-its-own-code.md), [1309](../../adr/1309-push-checks-every-source-before-connecting.md), [1310](../../adr/1310-one-level-refs-are-no-push-source-candidate.md), [1311](../../adr/1311-a-matching-push-to-an-empty-peer-refuses.md), [1312](../../adr/1312-a-default-push-destination-goes-through-the-explicit-matcher.md)
