# `config`

Nested-namespace porcelain for reading and writing git config across all four canonical scopes: `system`, `global`, `local`, `worktree`. Mirrors `git config` semantics byte-for-byte: values are written with git's own `write_pair` quoting/escaping grammar and read with git's full quoted-value grammar (quotes stripped, escapes decoded, continuations honoured), so any NUL-free value survives a round-trip and the on-disk bytes match what canonical git would write.

## Signature

```ts
repo.config: {
  readonly get: (input: { key: string; scope?: ConfigScope }) =>
    Promise<{ key: ConfigKey; value: string | null; scope: ConfigScope } |
            { key: ConfigKey; value: undefined }>;
  readonly getAll: (input: { key: string; scope?: ConfigScope }) =>
    Promise<{ key: ConfigKey; values: ReadonlyArray<{ value: string | null; scope: ConfigScope }> }>;
  readonly getRegexp: (input: { keyPattern: RegExp; valuePattern?: RegExp; scope?: ConfigScope }) =>
    Promise<{ entries: ReadonlyArray<{ key: ConfigKey; value: string | null; scope: ConfigScope }> }>;
  readonly list: (input?: { scope?: ConfigScope }) =>
    Promise<{ entries: ReadonlyArray<{ key: ConfigKey; value: string | null; scope: ConfigScope }> }>;
  readonly set: (input: { key: string; value: string; scope?: ConfigScope }) =>
    Promise<{ key: ConfigKey; value: string; scope: ConfigScope }>;
  readonly unset: (input: { key: string; scope?: ConfigScope }) =>
    Promise<{ key: ConfigKey; scope: ConfigScope; removed: true; previousValue: string | null } |
            { key: ConfigKey; scope: ConfigScope; removed: false }>;
  readonly unsetAll: (input: { key: string; scope?: ConfigScope }) =>
    Promise<{ key: ConfigKey; scope: ConfigScope; removed: number }>;
  readonly renameSection: (input: { oldName: string; newName: string; scope?: ConfigScope }) =>
    Promise<{ oldName: string; newName: string; scope: ConfigScope }>;
  readonly removeSection: (input: { name: string; scope?: ConfigScope }) =>
    Promise<{ name: string; scope: ConfigScope }>;
};

type ConfigScope = 'system' | 'global' | 'local' | 'worktree';
```

## Examples

```ts
// read a single value
const { value } = await repo.config.get({ key: 'user.email' });

// read across all scopes (precedence: system → global → local → worktree)
const allEmails = await repo.config.getAll({ key: 'user.email' });

// scope-filtered read
const localOnly = await repo.config.get({ key: 'user.name', scope: 'local' });

// write
await repo.config.set({ key: 'user.email', value: 'me@example.com' });

// idempotent removal
const r = await repo.config.unset({ key: 'user.signingkey' });
// r.removed is true (with previousValue) or false (with no previousValue)

// regex-filtered enumeration
const urls = await repo.config.getRegexp({ keyPattern: /^remote\..*\.url$/ });

// full-scope dump
const everything = await repo.config.list();
```

## Behaviour notes

- **Scope default:** writes target `local` unless `scope` is set. Reads merge across all active scopes when `scope` is omitted.
- **Bytes that are not UTF-8.** `get`, `getAll`, `getRegexp` and `list` return a [raw byte escape](log.md#commit-text) for each such byte, in values and in subsection names such as a branch name. A write keeps every raw byte of the file, and writes an escape you give as its byte.
- **Multi-valued keys:** `get` and `set` throw `CONFIG_MULTIPLE_VALUES` when the key has more than one entry in the active scope set. Use `getAll` / `unsetAll` for multi-valued keys.
- **Idempotent `unset`:** a missing key produces `{ removed: false }`, not an error (diverges from `git config --unset` exit-5). It still takes the lock.
- **Every write takes `<file>.lock`,** as git does. A held lock is waited for up to `core.configLockTimeout` milliseconds (default 1000; `0` tries once; a negative value waits without limit), then refused with `RESOURCE_LOCKED { resource: 'config', path }`, where `path` is the lock file. The last value of the key over the config scopes counts. A lock is never broken, whatever its age. The lock comes before the key's own refusals: behind a held lock, `set` or `unset` of a key held twice, or `removeSection` of an absent section, throws `RESOURCE_LOCKED`. `ctx.signal` ends the wait with `OPERATION_ABORTED`.
- **Calls of one repository object on one file queue,** so none is refused because of another. Two repository objects meet at the lock. In the browser they can still lose a write (see [security](../../understand/security.md#lock-files--atomicity)).
- **A config that is a symbolic link is followed,** 5 links at most: the target is locked and rewritten, and the link stays. A dangling link creates its target. A sixth link is replaced by a file. A repository config whose link leads out of the repository is refused (`PERMISSION_DENIED` or `PATHSPEC_OUTSIDE_REPO`).
- **The file's mode is kept,** read-only bits included. A write whose directory is missing throws `FILE_NOT_FOUND` and creates nothing.
- **Regex flavour:** `getRegexp` uses native JavaScript `RegExp`; not POSIX-ERE (R-185).
- **Exact subsection identity:** `[s]` and `[s ""]` are distinct sections everywhere. Entry writes targeting `s.k` (subsection `undefined`) never touch `[s ""]` blocks, and vice versa for `s..k` (subsection `''`) — identical to git's identity rule. A write to a missing section appends a new block of the correct form.
- **Empty-section keys:** `parseConfigKey` accepts `..k` → `{section: '', subsection: '', name: 'k'}` and `.x.k` → `{section: '', subsection: 'x', name: 'k'}`, representing the `[ ""]` and `[ "x"]` header families. The subsection-less form `.k` remains refused with `CONFIG_KEY_INVALID` reason `'empty-section'`, matching git's refusal.
- **Section-op old-name matching (raw, byte-exact, case-sensitive):** `removeSection` and `renameSection` match the old name against each header's raw dotted form: `[s]` → `s`, `[s "x"]` → `s.x`, `[s ""]` → `s.`, `[ ""]` → `.`, `[ "x"]` → `.x`. Plain names (no dot) and cross-family renames (`s → t.y`, `s.x → t`, etc.) are all supported. The old name is never validated — a case mismatch or malformed name simply misses all headers (`CONFIG_SECTION_NOT_FOUND`), matching git. All matching blocks are renamed or removed (multi-block support), including git's faithful `a.b` ambiguity: the deprecated `[a.b]` header and `[a "b"]` share the raw name `a.b`, so both match. The error carries the raw input verbatim (R-324).
- **Section-op new-name grammar:** the new name is parsed at the **first** dot — section part before, subsection (free-form) after. The section part must contain only alphanumeric / `-` chars; an empty whole name is refused; an empty section part is allowed when a dot follows (e.g. `.x` is valid). Grammar violations throw `INVALID_OPTION` with reason `invalid section name: <name>` (R-322). A newline in the new subsection is refused too (`INVALID_OPTION`, reason `subsection must not contain a newline or NUL`) — a deliberate divergence from git, which writes the newline raw and corrupts its own file (R-325).
- **Valueless keys (git NULL parity):** a `key` line with no `=` is a present-but-valueless entry — surfaced as `value: null`, distinct from `value: undefined` (key absent) and `''` (empty value after `key =`). Boolean interpretation maps `null` to `true` (`[core]` + `bare` ⇒ bare repository), and `getRegexp`'s `valuePattern` matches a `null` value as the empty string — both exactly like git (R-314). A malformed no-`=` line (`key ; c`, `bad!key`, `9key`) throws `CONFIG_PARSE_ERROR` where git dies `bad config line N`. Writes never emit valueless entries (git's CLI cannot either); `set` on a valueless entry replaces the line with canonical `key = value`, `unset` removes it (`previousValue: null`). Consuming commands that read a string-typed key for a real purpose — `commit` (`user.name`/`user.email`) and `fetch`/`push` (`remote.<n>.url`) — refuse a valueless entry with `CONFIG_MISSING_VALUE { key, source, line }`, reproducing git's two-line `missing value for '<key>'` / `bad config variable '<key>' in file '<F>' at line <N>` refusal. `--list`/`--get` still succeed on valueless keys, and `ParsedConfig` continues to treat valueless string fields as absent (R-315 D4). This resolves the deferred follow-up from R-315 (R-327/R-328/R-329; `docs/design/missing-value-refusal-parity.md`). An **int-typed** key reads differently: `core.loosecompression` / `core.compression` are validated **eagerly and fully** (git's `git_default_config` parity). A value git cannot parse as an integer — valueless, unparseable (`abc`, `1.5`), or beyond the signed-64-bit range — refuses `CONFIG_BAD_NUMERIC_VALUE { key, source, value, reason }`, reproducing git's **single-line** `fatal: bad numeric config value '<value>' for '<key>' in file <F>: <reason>` (one line, no `error:` prefix, unquoted file token, no `at line <N>` — a distinct shape from `CONFIG_MISSING_VALUE`). A value that parses but lies outside zlib's `-1..9` range (`10`, `99`, `-2`) refuses `CONFIG_BAD_ZLIB_LEVEL { level }`, reproducing git's bare `fatal: bad zlib compression level <N>`. Both refuse on the same eager-broad operational surface, reporting the first failing `[core]` entry by file line; `--list`/`--get` still succeed, and `ParsedConfig` treats an in-range int as `core.looseCompression` (honoured as the loose-object zlib level on write) and an invalid/valueless one as absent (R-353/R-354/R-355; `docs/design/int-config-valueless-refusal.md`). `core.maxTreeDepth` and `core.deltaBaseCacheLimit` are the other two int-typed keys read through `ParsedConfig`, and they share the same `CONFIG_BAD_NUMERIC_VALUE { key, source, value, reason }` shape, but neither sits on the eager-broad surface above: both are validated at a separate **repo-settings tier** — git's own `prepare_repo_settings` pair, reached at the object-store read and write, index, and commit-graph boundaries, plus explicit calls transcribing git's own per-builtin prologues, never the eager operational gate (see [`internals.md`](../primitives/internals.md#assertreposettingsvalid) and [R-859](../../RULINGS.md)). Their validation model still differs from the compression keys' the same way: git resolves each through a cached config-set lookup, so only the **effective, last-wins** entry is validated (an earlier invalid line overridden by a later valid one succeeds), whereas `core.compression` refuses on *any* malformed line regardless of what overrides it. `ParsedConfig` treats a valid value as `core.maxTreeDepth` (the tree-recursion depth cap, default 2048, honoured unclamped — see [`errors.md`](../errors.md)) or `core.deltaBaseCacheLimit` and an invalid one as absent — caught, for a command that reaches the repo-settings tier, at that tier rather than at open. **Scope divergence:** this porcelain's reads and writes span all four scopes (`system` → `global` → `local` → `worktree`, last-wins), but the library's own typed readers — including the one `core.maxTreeDepth` feeds — consult the **local** scope only, the same reader every other typed `core.*` key uses. A value set *only* in `~/.gitconfig` (global scope) is therefore honoured by canonical git and silently ignored by tsgit; `config --set --local core.maxTreeDepth <n>` is the reliable way to make it take effect.
- **Worktree scope:** gated on `extensions.worktreeConfig` in `local`, parsed with git's full boolean grammar (`true`/`TRUE`/`yes`/`on`/`1`/a valueless key all activate it — not only the literal lower-case `true` this used to require); inactive or absent throws `CONFIG_SCOPE_NOT_AVAILABLE`. A value git's grammar refuses throws `CONFIG_BAD_BOOLEAN_VALUE` instead — `extensions.worktreeConfig` is a discovery-tier key (alongside `core.bare`), so the malformed value refuses **every** command including this porcelain, before scope resolution is even reached.
- **Browser adapter:** `global` and `system` scopes throw `CONFIG_SCOPE_NOT_AVAILABLE` with `reason: 'browser-adapter'`.
- **Node adapter:** the `global` and `system` files are outside the repository's roots: a read finds nothing, with or without a scope named, and a write throws `PERMISSION_DENIED`.
- **No home directory:** where the host names none, or refuses to tell (Deno without `--allow-sys`), the `global` scope throws `CONFIG_SCOPE_NOT_AVAILABLE` with `reason: 'home-unresolved'` when it is named, and is skipped otherwise. A config named by `XDG_CONFIG_HOME` is still found.
- **Repository the acceptance gate rejects (`reason: 'repository-not-accepted'`):** `get`, `getAll`, `getRegexp` and `list` are the only commands on this porcelain that survive a repository the format-acceptance tier refuses — every write method still throws the carried format refusal. On the surviving four, the `local` and `worktree` scopes contribute nothing: a merged read (`scope` omitted) silently drops them and returns only what `global`/`system` hold, while naming `local` or `worktree` explicitly throws `CONFIG_SCOPE_NOT_AVAILABLE { scope, reason: 'repository-not-accepted' }` instead of reading the file. This is the same shared reason the ownership/trust gate raises for its own rejections — the literal names no particular gate on purpose.
- **Quote-on-write (git `write_pair` parity):** a value is wrapped in `"…"` iff it starts or ends with a space or contains `;`, `#`, or CR; `\` / `"` / LF / TAB are always escaped (`\\`, `\"`, `\n`, `\t`), quoted or not; CR and other control bytes are written raw (R-309, supersedes R-186's rules). Only NUL is rejected, with `CONFIG_VALUE_INVALID`.
- **Quoted-value read:** the reader decodes git's full value grammar — surrounding quotes stripped, quote spans concatenated, `\n`/`\t`/`\b`/`\"`/`\\` decoded, unquoted `#`/`;` starting comments, backslash-newline continuations. A malformed value (unknown escape, unclosed quote) throws `CONFIG_PARSE_ERROR` with the 1-based line and file, mirroring git's `fatal: bad config line N in file F` (R-308).
- **Section-name case on READ (git parity):** section names resolve **case-insensitively** — `[CORE]`, `[Core]` and `[core]` are one section, and entries under all three merge with git's ordinary last-wins precedence. Subsection names stay **case-sensitive**: `[remote "Origin"]` and `[remote "origin"]` are two different remotes. This is the read path only; the raw old-name matching used by `removeSection` / `renameSection` (above) is byte-exact and deliberately unchanged, matching git's own asymmetry between resolving a key and naming a block to rewrite. Pinned against real git by a cross-tool interop test.
- **Subsection names (git `get_extended_base_var` / `write_section` parity):** inside `[section "subsection"]` the reader decodes `\c` → `c` verbatim (no named escapes — `\t` is `t`); `]`, `#`, `;`, and CR are literal inside the quotes. The writer escapes only `\` and `"`; every other byte is written raw. Subsections may contain any byte except LF and NUL. A malformed quoted header (no whitespace before the quote, junk or space between the closing quote and `]`, unclosed quote, `\` at end of line) throws `CONFIG_PARSE_ERROR` exactly where git dies (R-312).
- **Writes onto malformed files (per-operation git parity):** `set`/`unset`/`unsetAll` parse the file before any surgery — a malformed quoted header refuses with `CONFIG_INVALID_FILE` (git's `invalid section name '<partial>'` + `invalid config file`), a malformed value with the read-shape `CONFIG_PARSE_ERROR`; nothing is written. `renameSection`/`removeSection` run on the **token stream** (header-recognition pass) rather than raw lines, so they are **same-line aware** — they correctly rename/remove a section whose header shares its line with an entry (`[a] key = v`) — while staying **lenient** like git's `copy_or_rename`: they never validate keys or values, so they still succeed on files holding malformed keys or values, and a malformed header never matches a source section (R-331, R-313).
- **Same-line header + entry (git char-wise parity):** a header and an entry on one physical line parse byte-faithfully — `[a] key = v` records `a.key = v`, `[a] key` records `a.key` valueless; the same-line entry obeys git's full value grammar (continuations, quotes, comments, CRLF) and the unified key grammar. On `set`/`unset`, the writer splits the shared line — it re-emits `[a]` on its own line followed by the canonical entry — exactly as git does (R-330).
- **Orphan (sectionless) keys:** a key before any `[section]` is recorded under git's empty-section name and surfaces on `--list` / `--get-regexp` as the **bare** key with no leading dot (`orphan`), distinct from `[ ""]`→`..k` and `[ "x"]`→`.x.k`. It is **not** addressable by `--get` / `set`: `parseConfigKey` refuses a dotless key with `CONFIG_KEY_INVALID` reason `'missing-name'`, the structured twin of git's `key does not contain a section`. A valid orphan line is recorded; a malformed one refuses the whole file (R-333).
- **Chained section headers:** `[a][b]` opens both sections on one physical line, and any following content lands under the **last** header (`[a][b]\nx=1` records `b.x=1`, with `a` an empty section). The writer keys the line on its first header and copies the rest as a raw tail, reproducing git's bytes (`renameSection` `a`→`c` on `[a][b]\nx=1` yields `[c]\n\t[b]\nx=1`). A malformed second-or-later span (`[a][b`, `[a][]`, `[a][ b]`) refuses with `CONFIG_PARSE_ERROR` (R-335).
- **Unquoted section-name grammar:** a plain (no-quote) section name is `[A-Za-z0-9.-]+` — alphanumeric plus dot and dash, digit-first allowed, with no leading, interior, or trailing whitespace. `[a ]`, `[ a]`, `[a b]`, `[]`, `[ core ]`, `[a_b]`, and the unclosed `[foo` all refuse with `CONFIG_PARSE_ERROR` (git's `bad config line N`). The previous lenient skip of bracket-shaped non-headers is gone, so every such line refuses like git rather than being swallowed as a comment. The quoted-subsection branch is unchanged (R-336).
- **Unified key grammar (`=` and no-`=` paths):** both paths now share one char-wise key scanner — first char alphabetic, then `[A-Za-z0-9-]*` — so the `=` path refuses exactly what the valueless path already did. `bad!key = v`, `9key = v`, `under_score = v`, `-key = v`, `key.dot = v`, and `key@at = v` throw `CONFIG_PARSE_ERROR` where they were previously accepted as garbage keys; a mid-key `#`/`;` (`ab#cd = v`) stays refused, matching git (R-332).
- **`push.default` and push-remote keys:** `[push] default` accepts one of `nothing`, `current`, `upstream`, `simple`, `matching` — case-sensitive (`Simple` is not accepted); `tracking` is a deprecated alias for `upstream`. Unset behaves as `simple` (applied by `push` at read time, not stored — absent stays absent). A present, non-valueless, unrecognized value is not silently dropped: `push` refuses eagerly — before resolving a remote or refspec, even given an explicit refspec — with `INVALID_PUSH_DEFAULT { value, source, line }`, reproducing git's `error: malformed value for push.default: <v>` / `error: must be one of nothing, matching, simple, upstream or current` / `fatal: bad config variable 'push.default' in file '<F>' at line <N>` refusal. `branch.<name>.pushRemote` is matched case-insensitively (`pushremote`); the subsectionless `remote.pushDefault` is read from a bare `[remote]` block with no subsection — a per-remote `[remote "x"] pushDefault` is not read. Both are lenient string fields like their siblings: a valueless entry is treated as absent, not refused. `--list`/`--get` return all three unchanged; see [`push`](push.md#behaviour) for how they combine into the resolved push remote and refspec (R-458).

## Errors

- `CONFIG_KEY_INVALID` — `key` failed `parseConfigKey` validation.
- `CONFIG_VALUE_INVALID` — `value` contains NUL (the only byte git's grammar cannot represent).
- `CONFIG_PARSE_ERROR` — a config file contains a malformed value (unknown escape, unclosed quote) or a malformed quoted-subsection header; carries the 1-based `line`, the file as `source`, and (for header malformations) the partially-accumulated `partialSectionName`.
- `CONFIG_INVALID_FILE` — a `set`/`unset` write refused because the file holds a malformed quoted-subsection header; carries `sectionName` (git's `invalid section name` diagnostic) and `source`.
- `CONFIG_MULTIPLE_VALUES` — single-value operation (`get` / `set` / `unset`) on a multi-valued key.
- `RESOURCE_LOCKED` — `resource: 'config'`: a write met a held `<file>.lock` for the whole wait.
- `CONFIG_BAD_NUMERIC_VALUE` — a write under a `core.configLockTimeout` that is no number, with no lock held too. Reads go on.
- `FILE_NOT_FOUND` — a write whose directory is missing.
- `CONFIG_SECTION_NOT_FOUND` — `renameSection` / `removeSection` old-name lookup missed all headers (no section header matched the raw dotted old-name); carries the raw input verbatim (e.g. `'s.'`, `'.'`, `'bad!name'`), matching git's `fatal: no such section: <name>` diagnostic.
- `INVALID_OPTION` — `renameSection` new-name validation failed: section-grammar violations carry reason `invalid section name: <name>`; a newline/NUL in the new subsection carries reason `subsection must not contain a newline or NUL`.
- `CONFIG_SCOPE_NOT_AVAILABLE` — `reason: 'worktree-extension-unset'` (`worktree` scope without the extension), `reason: 'browser-adapter'` (`global`/`system` on the browser adapter), `reason: 'home-unresolved'` (`global` on a host that names no home directory), or `reason: 'repository-not-accepted'` (`local`/`worktree` on a repository the acceptance tier rejected).
- `CONFIG_BAD_BOOLEAN_VALUE` — `core.bare` or `extensions.worktreeConfig` holds a value git's boolean grammar refuses; carries `{ key, source, value }`. Both are discovery-tier keys (`assertRepository`), so the refusal fires on every command — this porcelain included — before any operation-specific config is read.
- `CONFIG_SYSTEM_PATH_UNRESOLVED` — platform-specific system-config path could not be resolved.
- `NOT_A_REPOSITORY` — `ctx` does not target a repository.

## Design + rulings

- `docs/design/phase-20-6-config-porcelain.md`
- `docs/design/config-empty-subsection-matching.md` (section identity and addressing)
- `R-181` (surface shape)
- `R-182` (scopes)
- `R-183`
- `R-184`
- `R-185`
- `R-186`
- `R-187`
- `R-188`
- `R-308` (malformed values refuse like git)
- `R-309` (byte-exact `write_pair` grammar)
- `R-312` (subsection grammar)
- `R-313` (write-path refusals)
- `R-314` (valueless keys are `value: null`)
- `R-315` (valueless string-typed internals)
- `R-327` (detection mechanism: cold-path re-tokenize)
- `R-328` (`CONFIG_MISSING_VALUE` error shape and absolute `source`)
- `R-329` (refusal scope: identity + remote-URL)
- `docs/design/missing-value-refusal-parity.md`
- `R-353` (first int-typed key `core.looseCompression`, parser, honoured at loose-object write)
- `R-354` (`CONFIG_BAD_NUMERIC_VALUE` shape; eager-broad gate; cross-class file-line ordering)
- `R-355` (full validation: valued-invalid + `CONFIG_BAD_ZLIB_LEVEL`)
- `docs/design/int-config-valueless-refusal.md`
- `R-322` (trailing-dot addressing of `[s ""]`)
- `R-323` (identity and addressing gaps)
- `R-324` (byte-exact old-name matching)
- `R-325` (LF refusal in new subsection)
- `R-326` (exported section-op primitive signatures)
- `docs/design/char-wise-config-parser-parity.md` (same-line headers, orphan keys, unified key grammar)
- `R-330` (same-line entry tokens; writer splits the shared line)
- `R-331` (`renameSection`/`removeSection` on the token stream, same-line aware, still lenient)
- `R-332` (one key scanner for the `=` and no-`=` paths)
- `R-333` (orphan keys recorded, bare on `--list`, unaddressable by `--get`/`set`)
- `R-334` (raw-line header scan supplying the same-line end-offset)
- `R-335` (`[a][b]` chained headers; content under the last)
- `R-336` (plain section name grammar; lenient bracket skip removed)
- `docs/design/config-subsection-escaping.md`
- `docs/design/config-valueless-keys.md`
- `R-458` (`push.default` enum + `tracking` alias, `branch.<name>.pushRemote`, subsectionless `remote.pushDefault`)
- `docs/design/rev-on-idx-write.md` (repo-wide strict boolean refusal: grammar, tiering, the twelve consuming keys)
- `R-1346` (`CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_BOOLEAN_LITERAL`; discovery/default-config/consumer tiering)
