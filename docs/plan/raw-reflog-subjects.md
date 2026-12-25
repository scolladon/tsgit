# Plan — raw reflog subjects

> Source: design doc `docs/design/raw-reflog-subjects.md` · Rulings `R-1513 to R-1522`
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

<!-- cspell:words FFFD udce xbdad xbdb xbfb DCDFF AUTOCOMPACTION fcafd -->

## Shared context (binds every part)

```
subject bytes          63 61 66 e9
tsgit string           "caf\uDCE9"          an ESCAPE: the lone surrogate U+DC00 + byte, for 80..FF only
reflog, before         63 61 66 ef bf bd
reflog, after          63 61 66 e9
```

| # | Part | Files backend | Reftable backend | Needs |
|---|---|---|---|---|
| 1 | the port appends bytes | no change in the logs | none | — |
| 2 | a written line keeps its bytes | writers fixed | none | 1 |
| 3 | a read line keeps its bytes | readers fixed | none | 2 |
| 4 | a reftable that holds logs only is read | none | entries no longer lost | 3 |
| 5 | the reftable codec keeps its bytes | none | writers, readers, rewriters fixed | 4 |
| 6 | git's folding, never on a copied entry | fixed | fixed | 5 |
| 7 | the cut at 2,048 bytes | none | fixed | 6 |
| 8 | docs, ledger, `reports/api.json` | — | — | 7 |

The design's part 2 is two parts here (2 and 3): together they held more than five RED→GREEN cycles and more than six files.
Part 4 is not in the design: a ruling folded it in after the first plan. It stands alone because it repairs whole lost entries, not
bytes, and it comes before part 5 so that every reftable row of the raw suite runs on the stacks git really leaves.
Several parts share a file on purpose: the interop suite is created in part 2 and grows in parts 3 to 7, and the two codec modules and
the transaction change one behaviour per part, each with its own red rows and its own commit.

**Not in the plan.** The empty subject after leading blank lines (it stays in `docs/known-divergences.md`), ref names in a
reftable (`decodeSafeRefName`, `encodeLogKey`, `splitLogKey` keep their calls), `reftable.blockSize`, the tag reflog message,
`createPickCommit`, and the `log_position` tsgit writes in its own table of logs only (the header length, which git reads).

### Tools that exist

All in `src/domain/objects/encoding.ts`:

| Function | Does |
|---|---|
| `encode(str): Uint8Array` | plain UTF-8; a lone surrogate becomes `ef bf bd` |
| `decode(bytes): string` | plain UTF-8; drops a leading BOM; a bad byte becomes U+FFFD |
| `decodeEscapingInvalid(bytes): string` | keeps the BOM; a bad byte becomes its escape |
| `encodeEscaped(text): Uint8Array` | the exact inverse; a lone surrogate outside U+DC80–U+DCFF becomes `ef bf bd` |
| `wellFormed(text): string` | each lone surrogate becomes U+FFFD |
| `concatBytes(parts): Uint8Array` | joins |

### Rules for every part

- Work only in the worktree. Commit your own files, nothing else. Never `--no-verify`.
- Commit subject: one line, at most 100 characters, first letter of the subject in lower case. No body, no attribution line.
- No backlog, ruling, design or phase reference in source or test code. No ignore directive of any kind.
- Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')`; Arrange / Act / Assert comments; the function or object
  under test is `sut`, never a result. An error is asserted on its `.data`, never on its class alone.
- Place a new test by the title of the `describe` this plan names, never by a line number or a closing brace. Then check the
  nesting: `npx vitest run <file> --reporter=json` and read `ancestorTitles` of each new test.
- Interop first: run the new rows before the fix and see each one in the state (RED or GUARD) this plan gives. A row in another
  state is a blocker to report, not a row to adjust.
- Clean code: functions under 20 lines, early returns, `const`, named constants, comments that say why.
- `npm run check:test-pyramid` refuses a test title that is not Given / When / Then and a body without its three sections.
- The phase gate `npm run validate` is the session's. `reports/api.json` is regenerated once, in part 8, when the source is final:
  it is a pre-push gate, not a part gate.
- Size caps. With a prototype of parts 1 to 7 the `domain` chunk is 139,541 bytes over a cap of 139,500, so it FAILS by 41 bytes, and the
  no-build browser bundle is 401,969 of 402,000. Before part 4 the chunk had 13 bytes left. The session raises the cap after a clean
  build, in its own `chore(size):` commit: expect it. No part works around a cap, and no part gate runs it.

### Probe protocol (binds every agent)

A probe is a shell experiment against real `git` in a throwaway directory.

Never:
- Never run `rm`, `rm -rf`, `git gc`, `git prune`, `git reset`, `git checkout`, `git clean`, `git worktree remove` or any other deleting command — anywhere, for any reason. A throwaway is left in place; the operating system's temp cleanup owns it.
- Never run a git command with the worktree or the main checkout as its cwd unless it is read-only (`git --no-pager log/show/diff --no-ext-diff`, `git cat-file`, `git rev-parse`, `git ls-tree`, `git status`). Writes are the session's: one commit per unit of work, through the hooks.
- Never run the interactive shell's expansions in a script: zsh does not word-split an unquoted variable, so `$E git …` and `cd $R` fail in ways bash would not.

Always:
- `set -euo pipefail` as the first line of every probe script.
- One absolute throwaway: `d=$(mktemp -d) || exit 1`; every `cd` is `cd "$d/…" || exit 1`; every variable quoted; every path built from `$d`.
- Run the script with `bash "$script"`, never pasted into the interactive shell.
- Scrubbed environment and a user-only config, so the user's global git settings never leak into a pin: `env -i PATH="$PATH" HOME="$d/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$d/gitconfig"`, `[user]` name and email only, `-c commit.gpgsign=false -c gc.auto=0` on every git call.
- Repeat before concluding: a probabilistic outcome sampled once per hypothesis refutes every hypothesis; run the same unchanged shape two or three times first.
- Long output goes to a file outside the repository; read back only the lines that matter.

### State of each interop row

Measured with git 2.56.1 on a prototype, with the suite of part 2 grown to its final form. `R` red, `g` green. A column is the
state AFTER that part; "start" is the branch before part 2.

| Row | files: start, 2, 3, 4, 5, 6, 7 | reftable: start, 2, 3, 4, 5, 6, 7 |
|---|---|---|
| 7 writers | R g g g g g g | R R R R g g g |
| 6 rewriters, raw logs | g g g g g g g | R R R R g g g |
| `reflog` show, `stash list`, raw logs | R R g g g g g | R R R R g g g |
| a table of logs only: 7 rewriter rows, `reflog` show, `stash list` | — | R R R g g g g |
| a table of logs only: `fsck` reports no damaged table | — | g g g g g g g |
| compaction by 12 commits, ASCII logs | — | R R R g g g g |
| compaction by 12 commits, raw bytes | — | R R R R g g g |
| previous checkout of a raw branch name | — | g g g g g g g |
| folding: 5 `update-ref` rows and the `commit` row | R R R R R g g | R R R R R g g |
| folding: spaces and line breaks | g g g g g g g | g g g g g g g |
| copied entries, 2 rows | g g g g g g g | R R R R R g g |
| 2,040 × `x` + 20 × `é`; 2,041 × `x` + 20 × `é`; 2,049 × `x` | g g g g g g g | R R R R R R g |
| 2,048 × `x` | g g g g g g g | g g g g g g g |
| 2,047 × `x`, two spaces, `yy` | R R R R R g g | R R R R R R g |

**Reftable rewrite rows are deterministic by construction.** A `reflog delete` in another log does not always rewrite a small stack,
and an entry or a byte then survives by luck. So each row uses one of these shapes:

| Row | Shape |
|---|---|
| `reflog delete`, `stash drop`, raw committer, both copied entries | deletes in the SAME log as the entries it checks |
| `reflog expire --all`, `branch -m`, `remote rename` | writes the records of the checked log itself again |
| `reflog expire` in another log, over a table of logs only | measured to merge the stack: red in every run before the fix, green in every run after |
| compaction, both seeds | FORCES a compaction: git leaves many small tables, tsgit commits 12 times, and the test asserts that `tables.list` got shorter, that its first table is gone and that no table git wrote with logs only is left |

**No seed steps around a table of logs only.** git leaves one after a second `stash push`, or after a `reflog delete`. Part 4 makes tsgit
read it. The seeds of the raw suite do not pack the stack, and the compaction test compares `HEAD` too. The seeds of part 4 PROVE the
table is there before tsgit runs: they turn git's automatic compaction off with `GIT_TEST_REFTABLE_AUTOCOMPACTION=false`, a switch of git itself, because
`reftable.geometricFactor=1` still folds a small stack.

## Part 1 — the port appends bytes

### Context

Files. The script of this part edits most of them; you edit the first three lines by hand.

- `src/ports/file-system.ts` — the member `appendUtf8`, between writeUtf8 and exists, with its comment
- `src/adapters/*/*-file-system.ts` — three files: node/node-file-system.ts, memory/memory-file-system.ts, browser/browser-file-system.ts
- `src/repository/wrap-fs-validator.ts` — the property `appendUtf8`
- `src/application/primitives/record-ref-update.ts` — private appendReflogFile, the last function; by the script
- `src/application/primitives/reflog-store.ts` — appendReflog, the first function; by the script
- `test/**/*.ts` — 54 files, 136 lines hold the old name; by the script. Three get new rows by hand: test/unit/ports/file-system.contract.ts,
  test/unit/adapters/browser/browser-file-system.test.ts, test/unit/adapters/node/node-file-system-injected.test.ts

**Public surface: PUBLIC.** `append` is a new required member of the exported FileSystem interface, and `appendUtf8` is removed. It is the
breaking part of the change. Gates: the compiler finds every implementer and every double (three adapters, the wrapper, the test
doubles); the doc pages that name the member and reports/api.json are updated in part 8. There is no new error code, no new barrel entry
and no new command, so the exhaustiveness switches, the barrel tests, the facade key list and the doc-coverage gate do not move.

Now, in the port:

~~~ts
/** Append UTF-8 to a file, creating parent directories and the file as needed. Refuses a directory or a symbolic
 *  link at the leaf with PERMISSION_DENIED. Atomic per-call for line-sized writes (relies on O_APPEND). */
readonly appendUtf8: (path: string, content: string) => Promise<void>;
~~~

After:

~~~ts
/** Append bytes to a file, creating parent directories and the file as needed. Never reads or re-encodes what the
 *  file already holds. Refuses a directory or a symbolic link at the leaf with PERMISSION_DENIED. Atomic per call
 *  for line-sized writes (relies on O_APPEND). */
readonly append: (path: string, data: Uint8Array) => Promise<void>;
~~~

Node adapter, in class NodeFileSystem. Only the signature and the two appendFile calls change; the retry after ENOENT stays. Another
comment, above resolveWrite, lists the old name.

~~~ts
append = async (path: string, data: Uint8Array): Promise<void> => {
  const real = await this.resolveWrite(path);
  await this.assertWritableLeaf(real, path);
  await runFs(async () => {
    try {
      await this.fsOps.appendFile(real, data, { flag: APPEND_FLAGS });
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') throw err;
      await this.fsOps.mkdir(this.pathPolicy.dirname(real), { recursive: true });
      await this.fsOps.appendFile(real, data, { flag: APPEND_FLAGS });
    }
  }, path);
};
~~~

Memory adapter, in class MemoryFileSystem. Today it decodes the whole file and rewrites it, so a stored `e9` is damaged. The private
readExistingUtf8 goes. The refusals (directory, link at the leaf, parent that is a file) still come from write. Import concatBytes from
the domain's encoding module.

~~~ts
append = async (path: string, data: Uint8Array): Promise<void> => {
  const stored = this.files.get(this.walk(path, 'no-follow'));
  await this.write(path, stored === undefined ? data : concatBytes([stored, data]));
};
~~~

Browser adapter, in class BrowserFileSystem. A cast is needed: the DOM type refuses a Uint8Array over ArrayBufferLike, and write and
writeStream beside it already cast for the same reason.

~~~ts
async append(path: string, data: Uint8Array): Promise<void> {
  const handle = await this.resolveFileHandle(path, true);
  const existing = await handle.getFile();
  const writable = await handle.createWritable({ keepExistingData: true });
  await writable.write({ type: 'write', position: existing.size, data: data as BufferSource });
  await writable.close();
}
~~~

Wrapper: the same guard, then `fs.append(p, d)`.

Test helpers. The contract suite runs on the node adapter (three sync policies) and on the memory adapter; `env.fs` is the adapter and
`env.rootDir` its root. In the browser suite, the describe "BrowserFileSystem write / writeStream — resolves the written stat" has a
rootWithFile() whose fake handle counts written bytes: copy its shape. The node injected suite has fakeFsOps, posixPolicy and APPEND_FLAGS.

Dependency rules: a port cannot import application code, and an adapter may import the domain.

### TDD steps

1. RED — `file-system.contract.ts`, next to the test titled "Given an existing file, When appendUtf8, Then content is appended after the
   existing data":
   - "Given a file holding a byte that is not UTF-8, When append, Then the stored bytes are kept": write `63 e9 0a`, append `78 0a`, expect
     `read` to give `63 e9 0a 78 0a`.
   - "Given a missing file, When append is given bytes that are not UTF-8, Then the file holds those bytes": append `e9 0a`.

   Both fail: `env.fs.append` is not a function. (`appendUtf8` cannot take the bytes at all, and on memory it would store
   `63 ef bf bd 0a 78 0a`.)
2. RED — `browser-file-system.test.ts`, a new describe "BrowserFileSystem append": a fake handle whose `getFile` gives `{ size: 3 }` and whose
   `createWritable` records its options and what `write` receives. Expect `{ keepExistingData: true }`, then one
   `{ type: 'write', position: 3, data }` with `data` equal to the bytes `e9 0a`, then `close`. Fails: `append` is not a function.
3. GREEN — edit the port, the three adapters and the wrapper as above.
4. GREEN — the scripted rename. Save the script below OUTSIDE the repository, as `$d/rename-append.mjs` with `d=$(mktemp -d)`, and run this from
   the worktree root, in a file started with `bash <that file> "$d"` (zsh does not split the list):

   ```bash
   set -euo pipefail
   files=$(git grep -l appendUtf8 -- src/application test)
   node "$1/rename-append.mjs" $files
   ./node_modules/.bin/biome check --write $files > "$1/biome.log" 2>&1 || true
   ```

   ```js
   // Run from the worktree root: node <this file> $(git grep -l appendUtf8 -- src/application test)
   import { readFileSync, writeFileSync } from 'node:fs';
   import { createRequire } from 'node:module';
   import * as path from 'node:path';

   const ts = createRequire(path.join(process.cwd(), 'package.json'))('typescript');
   const MODULE = 'src/domain/objects/encoding.js';

   const specifierFrom = (file) => {
     const relative = path.relative(path.dirname(file), MODULE).split(path.sep).join('/');
     return relative.startsWith('.') ? relative : `./${relative}`;
   };
   const insideDelegate = (node) => {
     for (let at = node; at !== undefined; at = at.parent) {
       if (ts.isPropertyAssignment(at) && at.name.getText() === 'appendUtf8') return true;
     }
     return false;
   };

   for (const file of process.argv.slice(2)) {
     const text = readFileSync(file, 'utf8');
     const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
     const edits = [];
     const visit = (node) => {
       if (
         ts.isCallExpression(node) &&
         ts.isPropertyAccessExpression(node.expression) &&
         node.expression.name.text === 'appendUtf8' &&
         !insideDelegate(node)
       ) {
         const argument = node.arguments[1];
         edits.push([argument.getStart(), 'encode('], [argument.getEnd(), ')']);
       }
       ts.forEachChild(node, visit);
     };
     visit(source);
     if (edits.length > 0) {
       const imports = source.statements.filter(ts.isImportDeclaration);
       const own = imports.find((one) => one.moduleSpecifier.text === specifierFrom(file));
       const names = own?.importClause.namedBindings.elements;
       if (names === undefined) {
         edits.push([imports.at(-1).getEnd(), `\nimport { encode } from '${specifierFrom(file)}';`]);
       } else if (!names.some((one) => one.name.text === 'encode')) {
         edits.push([names[0].getStart(), 'encode, ']);
       }
     }
     const wrapped = edits
       .sort(([a], [b]) => b - a)
       .reduce((out, [at, inserted]) => out.slice(0, at) + inserted + out.slice(at), text);
     writeFileSync(file, wrapped.replaceAll('appendUtf8', 'append'));
   }
   ```

   It renames the member in code, titles and comments, wraps each second argument in `encode(…)`, and adds the import. It was run on this
   tree: 56 files change (2 in `src/application`, 54 in `test`), `biome check` then reports no error, and `check:types` is clean after step 3.
   The two callers in `src/application` get `encode(serializeReflogLine(…))`: the logs do not change in this part.
5. Two tests of `node-file-system-injected.test.ts` still fail, and only two. Both pin the old encoding option:
   - "Then fsOps.appendFile receives the utf-8 encoding AND O_APPEND composed with O_NOFOLLOW"
   - "Then the retry carries the same utf-8 encoding AND O_APPEND composed with O_NOFOLLOW"

   Give them `encode('entry\n')` as the data and `{ flag: APPEND_FLAGS }` as the options, and drop "utf-8 encoding" from the titles ("Then
   fsOps.appendFile receives the bytes AND …", "Then the retry carries the same bytes AND …").
6. GUARD — the four contract rows of the old member (new file, nested path, existing file, three calls in order), the two refusal tables
   (`pathCalls`, `createCalls`), the memory refusals over a directory and over a link, the node retry order, the wrapper rows. They pass because the
   refusals and the order do not change.
7. REFACTOR — `git grep -n appendUtf8 -- src test` prints nothing. Read `git --no-pager diff --no-ext-diff --stat`.

### Gate

```bash
npx vitest run test/unit/ports test/unit/adapters test/unit/repository test/unit/application/primitives test/unit/application/commands test/integration/submodules.test.ts test/integration/posix-only/node-fs-write-rename-refusals.test.ts test/parity
npm run check:types
./node_modules/.bin/biome check $(git diff --no-ext-diff --name-only HEAD -- src test)
npm run check:spelling
npm run check:test-pyramid
```

Run it from a file given to `bash`.

### Commit

`feat(ports)!: append bytes to a file, and remove the text append`

## Part 2 — a reflog line keeps the bytes of its message

### Context

- `src/application/primitives/record-ref-update.ts` — private appendReflogFile(ctx, ref, entry), the last function
- `src/application/primitives/reflog-store.ts` — appendReflog(ctx, ref, entry), the first function
- `test/unit/application/primitives/record-ref-update.test.ts` — describe "message sanitising"
- `test/unit/application/primitives/reflog-store.test.ts` — describe "appendReflog"
- `test/integration/raw-reflog-interop.test.ts` — NEW
- `test/integration/commit-text-*.ts` — three files: commit-text-fixtures.ts, commit-text-stops-interop.test.ts, commit-text-encoding-interop.test.ts

Nothing new is exported.

After part 1 both callers read `encode(serializeReflogLine(entry, ctx.hashConfig.hexLength))`. An escape in the line becomes `ef bf bd` there. The change
is one word at each caller, and its import:

~~~ts
await ctx.fs.append(path, encodeEscaped(serializeReflogLine(entry, ctx.hashConfig.hexLength)));
~~~

serializeReflogLine (src/domain/reflog/reflog-format.ts) and serializeIdentity (src/domain/objects/author-identity.ts) do not change: an escape
stands for 80 to FF, so it can bring in no line feed, tab, less-than or greater-than sign, and their refusals stay complete.

Every files-backend writer goes through one of the two callers: updateRef and applyRefUpdates (set, delete, reflogOnly), clone and
worktree add through commitRefUpdate and appendReflogFile; the public appendReflog. No command is edited.

Parsing is not changed here: readReflog still returns U+FFFD for such a byte until part 3. So the unit rows of this part read the FILE, with
ctx.fs.read, never readReflog.

The two suites of the commit-text change cut the subject out of raw rows, because tsgit lost its bytes. The cut goes:

| Where | Now | After |
|---|---|---|
| fixtures, textStateOf(dir, source) | for a raw source, replaces what follows the TAB in each log | returns the state; the source parameter goes |
| fixtures, expectSameTextState(run, source) | passes source on | the source parameter goes |
| stops suite, logsOf(dir, source) | the same replace | the source parameter goes |
| stops suite, textStateReader(source) | a closure over source | textStateOf itself is a StateReader |

Callers to update: in the encoding suite the test "Then tsgit leaves the state git leaves" (two calls) and one call of expectSameTextState; in the
stops suite the two tests "Then tsgit leaves the state git leaves" that read row.source, and "Then the logs are those git alone writes".
Their comments about U+FFFD go too. Drop an import or a row field only when nothing else reads it.

Fixtures the new suite reuses: from interop-helpers.ts, GIT_AVAILABLE, runGit(args, { env, input }) and runGitBytes(args); from rebase-patch-fixtures.ts,
DATED_ENV (person A, a@x, epoch 1700000000), git(dir, ...args), write(dir, name, content) and commitAll(dir, message); from commit-text-fixtures.ts,
amendWith(dir, { headers, message, person }), which stores a commit byte for byte and resets the branch to it.

### TDD steps

1. RED — create `test/integration/raw-reflog-interop.test.ts` with the harness, `WRITERS`, `REWRITERS` and the suite below, but with
   `const BACKENDS: ReadonlyArray<Backend> = ['files'];` and `describe.each(runnable([...WRITERS, ...REWRITERS]))`. Leave out what the linter
   calls unused until the part that uses it.
   - The 7 writers are RED: tsgit logs `ef bf bd` where git logs `e9`.
   - The 6 rewriters are GUARD: the files rewriter copies the bytes it parsed.

   Harness:

   ```ts
   /**
    * Cross-tool interop — reflog text that is not UTF-8. git and tsgit each run one command on their
    * copy of one history, and the logs they leave are compared byte for byte.
    *
    * @proves
    *   surface:        reflog
    *   bucket:         cross-tool-interop
    *   unique:         reflog bytes outside UTF-8 are written, copied and read as git does
    *   interopSurface: reflog, reftable
    */
   import { execFileSync } from 'node:child_process';
   import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
   import * as os from 'node:os';
   import * as path from 'node:path';
   import { afterAll, describe, expect, it, vi } from 'vitest';
   import { encodeEscaped } from '../../src/domain/objects/encoding.js';
   import type { ObjectId, RefName } from '../../src/domain/objects/index.js';
   import { openRepository } from '../../src/index.node.js';
   import type { Repository } from '../../src/repository.js';
   import { amendWith } from './commit-text-fixtures.js';
   import { GIT_AVAILABLE, runGit, runGitBytes } from './interop-helpers.js';
   import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

   type Backend = 'files' | 'reftable';

   const BACKENDS: ReadonlyArray<Backend> = ['files', 'reftable'];
   const POSIX = process.platform !== 'win32';
   const EPOCH_MILLIS = 1_700_000_000_000;
   const ROW_TIMEOUT = 60_000;
   const PERSON = 'A <a@x> 1700000000 +0000';
   const LOG_FORMAT = '--format=%H%x00%gn%x00%ge%x00%gs';

   const root = mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-reflog-'));
   let made = 0;

   const initRepo = (backend: Backend): string => {
     made += 1;
     const dir = path.join(root, `r${made}`);
     runGit(['init', '-q', '-b', 'main', `--ref-format=${backend}`, dir], { env: DATED_ENV });
     git(dir, 'config', 'user.name', 'A');
     git(dir, 'config', 'user.email', 'a@x');
     return dir;
   };

   /** Node cannot pass a raw byte in `argv`; `$(printf '\351')` in a shell can. */
   const shell = (dir: string, script: string): void => {
     execFileSync('sh', ['-c', script], { cwd: dir, env: DATED_ENV });
   };

   const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

   const idOf = (dir: string, rev: string): ObjectId => git(dir, 'rev-parse', rev).trim() as ObjectId;

   /** `git commit -F` with a message given as one character per byte. */
   const commitBytes = (dir: string, message: string): void => {
     writeFileSync(path.join(dir, '.git', 'raw-message'), Buffer.from(message, 'latin1'));
     git(dir, 'commit', '-q', '--allow-empty', '-F', '.git/raw-message');
   };

   /** base, then side's `caf\xE9` and main's `h\xE9ad`, both stored raw. HEAD on main. */
   const seedHistory = (dir: string): void => {
     write(dir, 'c', 'x\n');
     commitAll(dir, 'base');
     git(dir, 'checkout', '-q', '-b', 'side');
     write(dir, 's', 's\n');
     commitAll(dir, 's');
     amendWith(dir, { headers: '', message: 'caf\xE9\n', person: PERSON });
     git(dir, 'checkout', '-q', 'main');
     write(dir, 'm', 'm\n');
     commitAll(dir, 'm');
     amendWith(dir, { headers: '', message: 'h\xE9ad\n', person: PERSON });
   };

   const seedDirty = (dir: string): void => {
     seedHistory(dir);
     write(dir, 'c', 'changed\n');
   };

   /** `seedHistory`, then two raw entries in refs/stash and in the logs of side, main and HEAD. */
   const seedLogs = (dir: string): void => {
     seedHistory(dir);
     for (const content of ['1\n', '2\n']) {
       write(dir, 'c', content);
       git(dir, 'stash', 'push', '-q');
     }
     git(dir, 'checkout', '-q', 'side');
     commitBytes(dir, 'un\xE9');
     commitBytes(dir, 'deux\xE9');
     git(dir, 'checkout', '-q', 'main');
     commitBytes(dir, 'one\xE9');
     commitBytes(dir, 'two\xE9');
   };

   const filesUnder = (dir: string, prefix: string): ReadonlyArray<string> =>
     readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
       const name = path.join(prefix, entry.name);
       return entry.isDirectory() ? filesUnder(dir, name) : [name];
     });

   const reflogOf = (dir: string, ref: string): string =>
     latin1(runGitBytes(['-C', dir, 'reflog', 'show', LOG_FORMAT, ref]));

   const refsOf = (dir: string): ReadonlyArray<string> => [
     'HEAD',
     ...git(dir, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean),
   ];

   /** Every log, one character per byte: the files themselves, or what git reads from the stack. */
   const logsOf = (dir: string, backend: Backend): Readonly<Record<string, string>> => {
     if (backend === 'reftable') {
       return Object.fromEntries(refsOf(dir).map((ref) => [ref, reflogOf(dir, ref)]));
     }
     const logs = path.join(dir, '.git', 'logs');
     return Object.fromEntries(
       filesUnder(logs, '').map((name) => [name, readFileSync(path.join(logs, name), 'latin1')]),
     );
   };

   const withRepository = async <T>(
     dir: string,
     use: (repo: Repository) => Promise<T>,
   ): Promise<T> => {
     vi.useFakeTimers({ toFake: ['Date'] });
     vi.setSystemTime(EPOCH_MILLIS);
     try {
       const repo = await openRepository({ cwd: dir });
       try {
         return await use(repo);
       } finally {
         await repo.dispose();
       }
     } finally {
       vi.useRealTimers();
     }
   };

   interface Row {
     readonly label: string;
     /** The row passes a raw byte through a shell. */
     readonly shell?: true;
     readonly seed: (dir: string) => void;
     readonly theirs: (dir: string) => void;
     readonly ours: (repo: Repository, dir: string) => Promise<unknown>;
   }

   const runRow = async (
     backend: Backend,
     row: Row,
   ): Promise<{ readonly theirs: string; readonly ours: string }> => {
     const theirs = initRepo(backend);
     row.seed(theirs);
     const ours = `${theirs}-ts`;
     cpSync(theirs, ours, { recursive: true });
     row.theirs(theirs);
     await withRepository(ours, (repo) => row.ours(repo, ours));
     return { theirs, ours };
   };

   const runnable = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> =>
     rows.filter((row) => POSIX || row.shell !== true);

   const moveSide =
     (reflogMessage: string): Row['ours'] =>
     (repo, dir) =>
       repo.primitives.updateRef('refs/heads/side' as RefName, idOf(dir, 'main'), { reflogMessage });

   /** `git update-ref -m` with `octal` as `printf` reads it, against `updateRef` with `message`. */
   const updateRefRow = (label: string, octal: string, message: string): Row => ({
     label,
     shell: true,
     seed: seedHistory,
     theirs: (dir) => shell(dir, `git update-ref -m "$(printf '${octal}')" refs/heads/side main`),
     ours: moveSide(message),
   });

   const commitRow = (label: string, bytes: string, message: string): Row => ({
     label,
     seed: seedHistory,
     theirs: (dir) => commitBytes(dir, bytes),
     ours: (repo) => repo.commit({ message, allowEmpty: true }),
   });
   ```

   Writers, then rewriters. The commands stand apart from their seeds, because part 4 runs them over other seeds:

   ```ts
   const WRITERS: ReadonlyArray<Row> = [
     {
       label: 'a cherry-pick of a raw commit',
       seed: seedHistory,
       theirs: (dir) => git(dir, 'cherry-pick', 'side'),
       ours: (repo) => repo.cherryPick.run({ commits: ['side'] }),
     },
     commitRow('a commit whose message holds a raw byte', 'arg\xE9', 'arg\uDCE9'),
     {
       label: 'a revert of a raw commit',
       seed: seedHistory,
       theirs: (dir) => git(dir, 'revert', '--no-edit', 'HEAD'),
       ours: (repo) => repo.revert.run({ commits: ['HEAD'] }),
     },
     updateRefRow('a ref update whose message holds a raw byte', 'upd\\351', 'upd\uDCE9'),
     {
       label: 'a stash push on a raw commit',
       seed: seedDirty,
       theirs: (dir) => git(dir, 'stash', 'push', '-q'),
       ours: (repo) => repo.stash.push(),
     },
     {
       label: 'a stash push whose message holds a raw byte',
       shell: true,
       seed: seedDirty,
       theirs: (dir) => shell(dir, `git stash push -q -m "$(printf 'st\\351')"`),
       ours: (repo) => repo.stash.push({ message: 'st\uDCE9' }),
     },
     {
       label: 'a rebase of a raw commit',
       seed: (dir) => {
         seedHistory(dir);
         git(dir, 'checkout', '-q', 'side');
       },
       theirs: (dir) => git(dir, 'rebase', '-q', 'main'),
       ours: (repo) => repo.rebase.run({ upstream: 'main' }),
     },
   ];

   type Command = Pick<Row, 'theirs' | 'ours'>;

   const DELETE_IN_HEAD: Command = {
     theirs: (dir) => git(dir, 'reflog', 'delete', 'HEAD@{1}'),
     ours: (repo) => repo.reflog({ action: 'delete', ref: 'HEAD', index: 1 }),
   };

   const DELETE_IN_SIDE: Command = {
     theirs: (dir) => git(dir, 'reflog', 'delete', 'side@{0}'),
     ours: (repo) => repo.reflog({ action: 'delete', ref: 'side', index: 0 }),
   };

   const EXPIRE_NOTHING: Command = {
     theirs: (dir) =>
       git(dir, 'reflog', 'expire', '--expire=never', '--expire-unreachable=never', '--all'),
     ours: (repo) =>
       repo.reflog({ action: 'expire', all: true, expire: 'never', expireUnreachable: 'never' }),
   };

   const DROP_STASH: Command = {
     theirs: (dir) => git(dir, 'stash', 'drop', '-q', 'stash@{1}'),
     ours: (repo) => repo.stash.drop({ index: 1 }),
   };

   const RENAME_BRANCH: Command = {
     theirs: (dir) => git(dir, 'branch', '-m', 'side', 'moved'),
     ours: (repo) => repo.branch.rename({ from: 'side', to: 'moved' }),
   };

   const RENAME_REMOTE: Command = {
     theirs: (dir) => git(dir, 'remote', 'rename', 'origin', 'up'),
     ours: (repo) => repo.remote.rename({ from: 'origin', to: 'up' }),
   };

   const REWRITERS: ReadonlyArray<Row> = [
     { label: 'a reflog delete in a raw log', seed: seedLogs, ...DELETE_IN_HEAD },
     { label: 'a reflog expire that drops nothing', seed: seedLogs, ...EXPIRE_NOTHING },
     { label: 'a stash drop in a raw stack', seed: seedLogs, ...DROP_STASH },
     { label: 'a rename of a branch with a raw log', seed: seedLogs, ...RENAME_BRANCH },
     {
       label: 'a rename of a remote with a raw log',
       shell: true,
       seed: (dir) => {
         seedLogs(dir);
         git(dir, 'remote', 'add', 'origin', '.');
         const message = `"$(printf 'f\\351')"`;
         shell(dir, `git update-ref --create-reflog -m ${message} refs/remotes/origin/main side`);
       },
       ...RENAME_REMOTE,
     },
     {
       label: 'a reflog delete beside an entry whose committer is raw',
       shell: true,
       seed: (dir) => {
         seedHistory(dir);
         const name = `GIT_COMMITTER_NAME="$(printf 'J\\351')"`;
         const email = `GIT_COMMITTER_EMAIL="$(printf 'a\\351@x')"`;
         shell(dir, `${name} ${email} git update-ref -m one refs/heads/side main`);
         git(dir, 'update-ref', '-m', 'two', 'refs/heads/side', 'main~1');
       },
       ...DELETE_IN_SIDE,
     },
   ];
   ```

   Suite (`FOLDED`, `COPIED` and `LONG` join the list in parts 6 and 7):

   ```ts
   describe.skipIf(!GIT_AVAILABLE)('integration — reflog text that is not UTF-8 against git', () => {
     afterAll(() => {
       rmSync(root, { recursive: true, force: true });
     });

     describe.each(BACKENDS)('Given a repository on the %s backend', (backend) => {
       describe.each(runnable([...WRITERS, ...REWRITERS]))(
         'When git and tsgit each run $label',
         (row) => {
           it(
             'Then tsgit leaves the logs git leaves',
             async () => {
               // Arrange
               const sut = runRow;

               // Act
               const { ours, theirs } = await sut(backend, row);

               // Assert
               expect(logsOf(ours, backend)).toEqual(logsOf(theirs, backend));
             },
             ROW_TIMEOUT,
           );
         },
       );
     });
   });
   ```

   Two things not to change. `reflog expire` names BOTH cutoffs: with `--expire=never` alone, git's default for unreachable entries drops the
   old entries under the real clock, and tsgit keeps them under the fake one. The rows that pass a raw byte through a shell use octal
   in `printf`, because `dash` has no `\x`; they do not run on Windows.
2. RED — remove the cut from the commit-text fixtures and the stops suite. 20 of the 205 tests of the two suites fail, each on `e9` against
   `ef bf bd` in a log.
3. RED — `record-ref-update.test.ts`, in the describe "message sanitising", a new "Given a message holding the escape of a byte that is not UTF-8":
   `recordRefUpdate(ctx, BRANCH, ZERO_OID, OID_A, 'commit: caf\uDCE9')`; the log file ends in `63 61 66 e9 0a`. Fails: it ends in `ef bf bd 0a`.
4. RED — `reflog-store.test.ts`, in the describe "appendReflog", three rows, one field each (`it.each`): an entry whose `identity.name` is `J\uDCE9`, whose
   `identity.email` is `a\uDCE9@x`, whose `message` is `caf\uDCE9`. The file holds one byte `e9` and no `ef bf bd`. Fails: the reverse.
5. GUARD — `reflog-store.test.ts`: a message holding `\uD800`, a lone surrogate that names no byte, is stored as `ef bf bd`. It passes today and after.
6. GREEN — `encodeEscaped` at the two callers.
7. REFACTOR — none expected. Check that `commit-text-fixtures.ts` has no unused import or parameter left.

### Gate

```bash
npx vitest run test/unit/application/primitives/record-ref-update.test.ts test/unit/application/primitives/reflog-store.test.ts test/integration/raw-reflog-interop.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-text-stops-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives/record-ref-update.ts src/application/primitives/reflog-store.ts test/unit/application/primitives/record-ref-update.test.ts test/unit/application/primitives/reflog-store.test.ts test/integration/raw-reflog-interop.test.ts test/integration/commit-text-fixtures.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-text-stops-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(reflog): write the bytes of a message that is not UTF-8, as git does`

## Part 3 — a reflog read gives the bytes back

### Context

- `src/domain/reflog/reflog-format.ts` — the closure decodeField inside parseReflogEntryFromBytes; serializeReflogRewriteLineBytes; two comments
- `src/domain/reflog/reflog-entry.ts` — the comment of raw only; its type does not change
- `src/application/commands/internal/prior-checkout.ts` — private branchLeft(message)
- `test/unit/domain/reflog/reflog-format*.test.ts` — two siblings: the example suite and the properties suite
- `test/unit/application/commands/internal/prior-checkout-resolvers.test.ts`
- `test/integration/raw-reflog-interop.test.ts` — made in part 2

Nothing new is exported. ReflogEntry.raw stays, for the files backend only: the files rewriter copies the identity region, because git keeps an
odd committer such as `J<a@x>` and the fields would give `J <a@x>`.

**The parser.** decodeField(fieldStart, fieldEnd) takes the ASCII path when every byte is under 80, which does not change. Its last line goes from
decodePreservingBom to decodeEscapingInvalid. The new decoder also keeps a leading BOM. parseReflogBytes and parseReflogLenientBytes
both go through it. Every offset is taken from the Latin-1 projection before any decode, so no length moves.

**The rewriter without raw.** serializeReflogRewriteLineBytes(entry, hexLength) starts with:

~~~ts
if (entry.raw === undefined) {
  return TEXT_ENCODER.encode(serializeReflogRewriteLine(entry, hexLength));
}
~~~

It becomes encodeEscaped(serializeReflogRewriteLine(entry, hexLength)). TEXT_ENCODER stays: two ASCII calls below use it. The import line becomes
concatBytes, decodeEscapingInvalid, encodeEscaped.

**Comments that are no longer true**: on ReflogEntry.raw, on parseReflogBytes ("degrades to U+FFFD only where it occurs"), on
serializeReflogRewriteLineBytes ("a display string that lost a non-UTF-8 byte"), and in decodeField. Say what raw is for now: it keeps the spacing of an
identity that the fields cannot rebuild.

**The previous checkout.** branchLeft slices a branch NAME out of a subject. The ref store gives names with U+FFFD, so the name must not hold the escape:

~~~ts
return end === -1 ? undefined : wellFormed(target.slice(0, end));
~~~

`wellFormed` comes from the domain's encoding module. nthPriorCheckout, expandPriorCheckout and interpretBranchName all read branchLeft. Its marks are ASCII and its
positions stay inside one string, so the slices are right.

Other readers, checked in the design, need no edit: the reflog command's show and the stash list pass the strings through; delete, expire, `@{n}`,
`@{date}`, force-if-includes, the fork point, fsck and gc read ids and timestamps; stash drop copies entries with raw.

Test helpers. The example suite has bytesFrom(...parts) (strings as UTF-8, numbers as bytes), OID_A, OID_B, IDENTITY and ENTRY. The properties suite imports
arbReflogLineBytes(hexLength) from the arbitraries beside it: it draws name, email and message bytes from 20 to FF. The resolvers suite has switchedRepo(), a memory
repository whose HEAD went main, feature, main, and returns { ctx, feature }.

### TDD steps

1. RED — `raw-reflog-interop.test.ts`: add the two reader tests inside the backend describe, after the rows. Both fail: the strings hold U+FFFD, so they
   encode to `ef bf bd`. Two helpers, before the suite:

   ```ts
   /** `reflog show` by tsgit, spelt as `reflogOf` spells git's. */
   const shownBy = async (dir: string, ref: string): Promise<string> => {
     const shown = await withRepository(dir, (repo) => repo.reflog({ ref }));
     const lines = (shown.kind === 'show' ? shown.entries : []).map(({ entry }) =>
       [entry.newId, entry.identity.name, entry.identity.email, entry.message].join('\0'),
     );
     return latin1(encodeEscaped(lines.map((line) => `${line}\n`).join('')));
   };

   const stashListOf = (dir: string): string =>
     latin1(runGitBytes(['-C', dir, 'stash', 'list', '--format=%gs']));

   const stashesListedBy = async (dir: string): Promise<string> => {
     const { entries } = await withRepository(dir, (repo) => repo.stash.list());
     return latin1(encodeEscaped(entries.map(({ message }) => `${message}\n`).join('')));
   };
   ```

   The tests:

   ```ts
       describe('When tsgit shows a raw log git wrote', () => {
         it('Then the ids, names, emails and messages give back the bytes git prints', async () => {
           // Arrange
           const dir = initRepo(backend);
           seedLogs(dir);
           const sut = shownBy;

           // Act
           const result = await sut(dir, 'HEAD');

           // Assert
           expect(result).toBe(reflogOf(dir, 'HEAD'));
         });
       });

       describe('When tsgit lists a raw stash stack git wrote', () => {
         it('Then the messages give back the bytes git prints', async () => {
           // Arrange
           const dir = initRepo(backend);
           seedLogs(dir);
           const sut = stashesListedBy;

           // Act
           const result = await sut(dir);

           // Assert
           expect(result).toBe(stashListOf(dir));
         });
       });
   ```

2. RED — `reflog-format.test.ts`, describe "parseReflogBytes": the test "Then the display strings carry U+FFFD and raw carries the exact on-disk bytes" becomes "Then
   the strings carry the escape of the byte and raw carries the exact on-disk bytes", with `'Ad\uDCE9 Lovelace'` and `'commit: caf\uDCE9'`. It is the only
   existing unit test that changes in parts 2 to 7. Add a row for the email, and one row through `parseReflogLenientBytes`. They fail: U+FFFD.
3. GREEN — `decodeField`.
4. RED — `reflog-format.test.ts`, describe "serializeReflogRewriteLineBytes", in "Given an entry with no raw slices": a message `caf\uDCE9` gives the bytes `63 61 66 e9`.
   Fails: `ef bf bd`.
5. RED — `reflog-format.properties.test.ts`, 200 runs, "Given an arbitrary reflog line whose name, email and message hold any bytes": parse
   `arbReflogLineBytes(40)` with `parseReflogBytes`, drop `raw` (`const { raw: _raw, ...entry }`), serialize with `serializeReflogRewriteLineBytes`, expect the line.
   Fails on the first byte that is not UTF-8.
6. GREEN — `encodeEscaped` in the branch without `raw`.
7. RED — `prior-checkout-resolvers.test.ts`, a new "Given HEAD left a branch whose name is not UTF-8": from `switchedRepo()`, append to `logs/HEAD` the bytes of
   `<feature> <feature> Ada <a@x> 1700000100 +0000<TAB>checkout: moving from caf<e9> to main<LF>`. When `nthPriorCheckout(ctx, '@{-1}')`, then the result
   is `'caf\uFFFD'`. Fails at this step: after the GREEN of step 3 it is `'caf\uDCE9'`. (Before step 3 it passed; the row keeps today's name.)
8. GREEN — `wellFormed` in `branchLeft`.
9. GUARD — the existing rows for a BOM at the start of a message, for a valid two-byte character, for a non-canonical identity spacing kept by the rewrite, and the
   byte round trip with `raw`. They pass because the ASCII path, the BOM rule and `raw` do not change.
10. REFACTOR — the four comments.

### Gate

```bash
npx vitest run test/unit/domain/reflog test/unit/application/commands/internal/prior-checkout-resolvers.test.ts test/unit/application/commands/reflog.test.ts test/unit/application/commands/stash.test.ts test/unit/application/primitives/ref-store.test.ts test/integration/raw-reflog-interop.test.ts test/integration/reflog-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/domain/reflog/reflog-format.ts src/domain/reflog/reflog-entry.ts src/application/commands/internal/prior-checkout.ts test/unit/domain/reflog/reflog-format.test.ts test/unit/domain/reflog/reflog-format.properties.test.ts test/unit/application/commands/internal/prior-checkout-resolvers.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(reflog): return the bytes of an entry that is not UTF-8 in its strings`

## Part 4 — a table that holds logs only is read

### Context

- `src/domain/refs/reftable/reftable-log.ts` — collectLogBlocks, the constant beside INDEX_BLOCK_TYPE, and the comment of LoadedReftable.logBlocks
- `test/unit/domain/refs/reftable/reftable-log.test.ts`
- `test/integration/raw-reflog-interop.test.ts` — the harness of part 2, the reader helpers of part 3

Nothing new is exported.

**The defect.** When a table has no ref, git writes its first log block right after the file header and leaves `log_position` at 0 in the footer. collectLogBlocks takes 0 for
"no logs": tsgit reads none of the entries, or none of the deletions, and its next merge of the stack drops them from disk.

~~~
one commit, then two stash pushes by git            git reflog show HEAD     tsgit
before any tsgit write                              3 entries                2 entries
after a tsgit reflog expire of refs/heads/main      2 entries                2 entries      (git's own expire leaves 3)
~~~

The bytes git writes (177 bytes, version 1):

~~~
offset 24   67          'g', a log block
offset 25   00 00 7c    124 = 24 (file header) + 4 (block header) + 96 (inflated payload)
footer      log_position = 0
~~~

So the length of that one block counts the file header, as the length of a first ref block does. Every later block counts its own four header bytes only.

**The fix**, all in reftable-log.ts. Two private functions before collectLogBlocks:

~~~ts
const LOG_BLOCK_TYPE = 'g';

/** Where the log blocks start, undefined when the table holds none. git leaves
 *  log_position at 0 in a table of logs only: its first block is a log block. */
function logSectionStart(table: Reftable): number | undefined {
  if (table.footer.logPosition !== 0) return table.footer.logPosition;
  const firstBlock = table.header.headerLength;
  return blockTypeAt(table, firstBlock) === LOG_BLOCK_TYPE ? firstBlock : undefined;
}

/** The header bytes a log block's block_len counts: its own four, and the file
 *  header too when git wrote the block as the first of the file. */
function logBlockHeaderBytes(table: Reftable, offset: number): number {
  const sharesFileHeader = table.footer.logPosition === 0 && offset === table.header.headerLength;
  return LOG_BLOCK_HEADER_LENGTH + (sharesFileHeader ? table.header.headerLength : 0);
}
~~~

In collectLogBlocks:

| Now | After |
|---|---|
| returns [] when footer.logPosition is 0 | sectionStart = logSectionStart(table); returns [] when it is undefined |
| let offset = table.footer.logPosition | let offset = sectionStart |
| declaredPayloadBytes = readUint24(…) - LOG_BLOCK_HEADER_LENGTH | headerBytes = logBlockHeaderBytes(table, offset), then readUint24(…) - headerBytes |
| the reason "declares block_len N, shorter than the 4-byte header it must contain" | N = declaredPayloadBytes + headerBytes, and headerBytes in place of the constant; unchanged for every other block |

The comment of logBlocks, "Empty when footer.logPosition === 0", becomes wrong: "Empty when the table holds no log block."

**What does not change.** logSectionEnd, reachedLogIndex, logBlockBounds, walkLogBlockRecords. The read of the first block's type is always in bounds: parseReftable has already checked that the
header and the footer are there, and in an empty table that byte is the footer's own `R`. tsgit's own table of logs only gives `log_position` the header length, not 0, and its
length does not count the header: it takes the unchanged path. Do not touch the writer.

**Restart offsets.** Those of the first block are biased by the file header too. Checked: in src, nothing reads LogBlockBounds.restartOffsets of a log block. The two binary searches that use
restart offsets are in reftable-block.ts and take ref and index blocks. The integrity check of the reftable store loads each table and walks it forward. So no verifier needs a change;
the fsck row below pins it.

Test helpers. reftable-log.test.ts: buildRawLogBlock(payloadLength, declaredLengthOverride), buildReftableLogBlock, buildReftable({ version, blocks, logPosition }), entrySpec(), deflate, inflateAt, and
expectReftableRefusal(promise, reasonContains, check), which asserts the code, the reason and the check. Existing rows that must stay green: every table whose log_position is the header length, and the
row "shorter than" of an ordinary block (block_len 2, 4-byte header).

### TDD steps

1. RED — `raw-reflog-interop.test.ts`. Every row is in ASCII: raw bytes are part 5's. Helpers and rows, after `REWRITERS`. A comment right after the header block of the file,
   `// cspell:words AUTOCOMPACTION`, keeps the spelling gate green.

   ```ts
   const FILE_HEADER_LENGTH = 24;
   const FOOTER_LENGTH = 68;
   const LOG_POSITION_AT = FILE_HEADER_LENGTH + 24;

   const tablesOf = (dir: string): ReadonlyArray<string> =>
     readFileSync(path.join(dir, '.git/reftable/tables.list'), 'utf8').trim().split('\n');

   /** The tables git gives a `log_position` of 0 although their first block is a log block. */
   const logsOnlyTables = (dir: string): ReadonlyArray<string> =>
     tablesOf(dir).filter((name) => {
       const bytes = readFileSync(path.join(dir, '.git/reftable', name));
       const position = bytes.readBigUInt64BE(bytes.length - FOOTER_LENGTH + LOG_POSITION_AT);
       return bytes[FILE_HEADER_LENGTH] === 'g'.charCodeAt(0) && position === 0n;
     });

   /** Runs git without its automatic compaction, so each command leaves the tables it wrote. */
   const gitUnfolded = (dir: string, ...args: ReadonlyArray<string>): string =>
     runGit(['-C', dir, ...args], {
       env: { ...DATED_ENV, GIT_TEST_REFTABLE_AUTOCOMPACTION: 'false' },
     });

   /** `build`, then the proof that the stack it leaves has a table of logs only. */
   const withLogsOnlyTable =
     (build: (dir: string) => void): Row['seed'] =>
     (dir) => {
       build(dir);
       expect(logsOnlyTables(dir)).not.toEqual([]);
     };

   /** Three ASCII entries or more in the logs of side, main, HEAD and origin/main, and in refs/stash. */
   const seedPlainLogs = (dir: string): void => {
     write(dir, 'c', 'x\n');
     commitAll(dir, 'base');
     git(dir, 'checkout', '-q', '-b', 'side');
     for (const message of ['s1', 's2']) commitAll(dir, message);
     git(dir, 'checkout', '-q', 'main');
     for (const message of ['m1', 'm2']) commitAll(dir, message);
     git(dir, 'remote', 'add', 'origin', '.');
     for (const rev of ['side~2', 'side~1', 'side']) {
       git(dir, 'update-ref', '--create-reflog', '-m', rev, 'refs/remotes/origin/main', rev);
     }
     for (const content of ['1\n', '2\n', '3\n']) {
       write(dir, 'c', content);
       git(dir, 'stash', 'push', '-q');
     }
   };

   /** A delete of `entry` by git writes a table that holds the records of that log and no ref. */
   const entryDeleted = (entry: string): Row['seed'] =>
     withLogsOnlyTable((dir) => {
       seedPlainLogs(dir);
       gitUnfolded(dir, 'reflog', 'delete', '--rewrite', entry);
     });

   /** The `reset` of a stash push moves no ref the second time: it writes a log entry of HEAD alone. */
   const stashTwice = (dir: string): void => {
     for (const content of ['1\n', '2\n']) {
       write(dir, 'c', content);
       gitUnfolded(dir, 'stash', 'push', '-q');
     }
   };

   const stashedTwice = withLogsOnlyTable((dir) => {
     write(dir, 'c', 'x\n');
     commitAll(dir, 'base');
     stashTwice(dir);
   });

   const LOGS_ONLY: ReadonlyArray<Row> = [
     {
       label: 'a reflog delete in HEAD',
       seed: entryDeleted('HEAD@{4}'),
       ...DELETE_IN_HEAD,
     },
     {
       label: 'a reflog delete in a branch',
       seed: entryDeleted('side@{1}'),
       ...DELETE_IN_SIDE,
     },
     {
       label: 'a reflog expire that drops nothing',
       seed: entryDeleted('HEAD@{4}'),
       ...EXPIRE_NOTHING,
     },
     {
       label: 'a stash drop',
       seed: entryDeleted('stash@{1}'),
       ...DROP_STASH,
     },
     {
       label: 'a rename of a branch',
       seed: entryDeleted('side@{1}'),
       ...RENAME_BRANCH,
     },
     {
       label: 'a rename of a remote',
       seed: entryDeleted('origin/main@{1}'),
       ...RENAME_REMOTE,
     },
     {
       label: 'a reflog expire in another log',
       seed: stashedTwice,
       theirs: (dir) =>
         git(
           dir,
           'reflog',
           'expire',
           '--expire=never',
           '--expire-unreachable=never',
           'refs/heads/main',
         ),
       ours: (repo) =>
         repo.reflog({
           action: 'expire',
           ref: 'refs/heads/main',
           expire: 'never',
           expireUnreachable: 'never',
         }),
     },
   ];
   ```

   Then the seeds of the compaction. Part 5 adds a second line to `COMPACTED`:

   ```ts
   /** `build`, then many small tables, one of them of logs only. */
   const inManyTables = (build: (dir: string) => void): Row['seed'] =>
     withLogsOnlyTable((dir) => {
       build(dir);
       stashTwice(dir);
       for (const name of ['b1', 'b2', 'b3', 'b4']) gitUnfolded(dir, 'branch', name);
     });

   /** Seeds whose stack a run of commits by tsgit compacts. */
   const COMPACTED: ReadonlyArray<Pick<Row, 'label' | 'seed'>> = [
     { label: 'ASCII logs', seed: inManyTables(seedPlainLogs) },
   ];
   ```

   The suite, after the describe of the backends:

   ```ts
     describe('Given a reftable stack in which one table holds logs only', () => {
       describe.each(LOGS_ONLY)('When git and tsgit each run $label', (row) => {
         it(
           'Then tsgit leaves the logs git leaves',
           async () => {
             // Arrange
             const sut = runRow;

             // Act
             const { ours, theirs } = await sut('reftable', row);

             // Assert
             expect(logsOf(ours, 'reftable')).toEqual(logsOf(theirs, 'reftable'));
           },
           ROW_TIMEOUT,
         );
       });

       describe('When tsgit shows the log that table adds an entry to', () => {
         it('Then it lists the entries git lists', async () => {
           // Arrange
           const dir = initRepo('reftable');
           stashedTwice(dir);
           const sut = shownBy;

           // Act
           const result = await sut(dir, 'HEAD');

           // Assert
           expect(result).toBe(reflogOf(dir, 'HEAD'));
         });
       });

       describe('When tsgit lists a stash stack git took an entry out of', () => {
         it('Then it lists the stashes git lists', async () => {
           // Arrange
           const dir = initRepo('reftable');
           entryDeleted('stash@{1}')(dir);
           const sut = stashesListedBy;

           // Act
           const result = await sut(dir);

           // Assert
           expect(result).toBe(stashListOf(dir));
         });
       });

       describe('When tsgit checks the repository', () => {
         it('Then it reports no damaged table', async () => {
           // Arrange
           const dir = initRepo('reftable');
           stashedTwice(dir);
           const sut = withRepository;

           // Act
           const result = await sut(dir, (repo) => repo.fsck());

           // Assert
           expect(JSON.stringify(result)).not.toContain('badReftableTable');
         });
       });
     });

     describe.each(COMPACTED)('Given a reftable stack of many tables with $label', ({ seed }) => {
       describe('When twelve commits by tsgit compact the stack', () => {
         it('Then every entry git wrote is kept', async () => {
           // Arrange
           const dir = initRepo('reftable');
           seed(dir);
           const refs = ['refs/heads/side', 'refs/stash', 'HEAD'];
           const tablesBefore = tablesOf(dir);
           const logsBefore = refs.map((ref) => reflogOf(dir, ref));
           const sut = withRepository;

           // Act
           await sut(dir, async (repo) => {
             for (let index = 0; index < 12; index += 1) {
               await repo.commit({ message: `c${index}`, allowEmpty: true });
             }
           });

           // Assert
           expect(tablesOf(dir).length).toBeLessThan(tablesBefore.length);
           expect(tablesOf(dir)).not.toContain(tablesBefore[0]);
           expect(logsOnlyTables(dir)).toEqual([]);
           for (const [index, before] of logsBefore.entries()) {
             expect(reflogOf(dir, refs[index] as string).endsWith(before)).toBe(true);
           }
         });
       });
     });
   ```

   Measured before the fix, then after it:

   | Row | Before | After | Why it is red |
   |---|---|---|---|
   | a reflog delete in HEAD | RED | green | the wrong entry goes, and one is lost |
   | a reflog delete in a branch | RED | green | the entry git deleted comes back |
   | a reflog expire that drops nothing | RED | green | the entry git deleted comes back |
   | a stash drop | RED | green | the stash git took out comes back |
   | a rename of a branch | RED | green | the entry git deleted comes back under the new name |
   | a rename of a remote | RED | green | the same |
   | a reflog expire in another log | RED | green | the last entry of HEAD is gone from disk |
   | `reflog` show | RED | green | 2 entries, git shows 3 |
   | `stash list` | RED | green | a stash too many |
   | compaction, ASCII logs | RED | green | entries of HEAD are gone from disk |
   | `fsck` reports no damaged table | GUARD | green | an unread table is not a damaged one; it fails if the block length is taken without the file header |

   Two traps, both met on the prototype. `HEAD@{1}` as the deleted entry gives green rows by luck, since the entries around it read alike: keep `HEAD@{4}`. `git stash drop` also moves a ref, so its
   table is not of logs only: keep `reflog delete --rewrite stash@{1}`.
2. RED — `reftable-log.test.ts`. Helpers beside `buildLogOnlyReftable`; import `hexToBytes` from the domain's encoding module:

   ```ts
   /** The bytes git 2.56.1 writes for a table that holds one log entry of HEAD and no ref. */
   const GIT_LOGS_ONLY_TABLE = [
     '5245465401001000000000000000000700000000000000076700007c78da63c8f470757461f80f013f9a17fc597fcd',
     'db60a6f88176e71f6c0957259fee798b4d8cd19139d1a1a275e5b9870c0c0c6245a9c5a925560ab9f9659979e90a25',
     'f90a2033b9181864181801a7e82b8d5245465401001000000000000000000700000000000000070000000000000000',
     '00000000000000000000000000000000000000000000000000000000000000003e6f7067',
   ].join('');

   /** `block` as git writes it first in a file: its declared length counts the file header. */
   function asFirstBlock(block: Uint8Array, headerLength: number): Uint8Array {
     const bytes = block.slice();
     const view = new DataView(bytes.buffer);
     const declared = (view.getUint8(1) << 16) + view.getUint16(2) + headerLength;
     view.setUint8(1, (declared >>> 16) & 0xff);
     view.setUint16(2, declared & 0xffff);
     return bytes;
   }

   /** `blocks` right after the header, with the `log_position` of 0 git gives such a table. */
   function buildTableWithoutLogPosition(
     blocks: ReadonlyArray<Uint8Array>,
     version: 1 | 2 = 1,
   ): Uint8Array {
     return version === 1
       ? buildReftable({ version, blocks, logPosition: 0 })
       : buildReftable({ version, hashId: 'sha1', blocks, logPosition: 0 });
   }

   const logBlockOf = (refName: string): Promise<Uint8Array> =>
     buildReftableLogBlock({ records: [{ refName, updateIndex: 5n, entry: entrySpec() }] }, deflate);

   const loggedNames = (table: Awaited<ReturnType<typeof loadReftable>>): ReadonlyArray<string> =>
     Array.from(iterateReftableLogs(table), (record) => record.name);
   ```

   Rows, first in the describe "reftable-log" (`biome check --write` rewraps two lines):

   ```ts
     describe('Given a table whose first block is a log block and whose log_position is 0', () => {
       describe('When loading the bytes git writes for it', () => {
         it('Then its entry is read', async () => {
           // Arrange
           const bytes = hexToBytes(GIT_LOGS_ONLY_TABLE);
           const sut = loadReftable;

           // Act
           const result = await sut(bytes, inflateAt);

           // Assert
           const id = '83a0fcafd64b309917c08743f80660d519e5bced';
           expect(Array.from(iterateReftableLogs(result))).toStrictEqual([
             {
               name: 'HEAD',
               updateIndex: 7n,
               entry: {
                 kind: 'entry',
                 oldId: id,
                 newId: id,
                 identity: {
                   name: 'A',
                   email: 'a@x',
                   timestamp: 1_700_000_000,
                   timezoneOffset: '+0000',
                 },
                 message: 'reset: moving to HEAD\n',
               },
             },
           ]);
         });
       });

       describe.each([
         { version: 1, headerLength: 24 },
         { version: 2, headerLength: 28 },
       ] as const)('When loading version $version with two log blocks', ({ version, headerLength }) => {
         it('Then only the length of the first block counts the file header', async () => {
           // Arrange
           const first = asFirstBlock(await logBlockOf('refs/heads/a'), headerLength);
           const second = await logBlockOf('refs/heads/b');
           const sut = loadReftable;

           // Act
           const result = await sut(buildTableWithoutLogPosition([first, second], version), inflateAt);

           // Assert
           expect(loggedNames(result)).toEqual(['refs/heads/a', 'refs/heads/b']);
         });
       });

       describe('When the first block declares less than the two headers it must count', () => {
         it('Then it refuses with block-bounds', async () => {
           // Arrange
           const bytes = buildTableWithoutLogPosition([await buildRawLogBlock(10, 27)]);
           const sut = loadReftable;

           // Act & Assert
           await expectReftableRefusal(
             sut(bytes, inflateAt),
             'declares block_len 27, shorter than the 28-byte header',
             'block-bounds',
           );
         });
       });

       describe('When the first block declares more than it inflates to', () => {
         it('Then it refuses with block-bounds', async () => {
           // Arrange
           const bytes = buildTableWithoutLogPosition([await buildRawLogBlock(10, 24 + 4 + 11)]);
           const sut = loadReftable;

           // Act & Assert
           await expectReftableRefusal(
             sut(bytes, inflateAt),
             'inflated to 10 bytes, not its declared 11',
             'block-bounds',
           );
         });
       });

       describe('When the deflate stream of the first block is cut short', () => {
         it('Then it refuses with block-bounds', async () => {
           // Arrange
           const whole = asFirstBlock(await logBlockOf('refs/heads/a'), 24);
           const bytes = buildTableWithoutLogPosition([whole.subarray(0, whole.length - 8)]);
           const sut = loadReftable;

           // Act & Assert
           await expectReftableRefusal(
             sut(bytes, inflateAt),
             'log block at file offset 24 failed to inflate',
             'block-bounds',
           );
         });
       });
     });

     describe('Given a table whose log_position is 0 and whose first block is no log block', () => {
       describe.each([
         { label: 'a ref block', type: 'r' },
         { label: 'an object block', type: 'o' },
         { label: 'an index block', type: 'i' },
       ])('When its first block is $label', ({ type }) => {
         it('Then it holds no log block', async () => {
           // Arrange
           const block = asFirstBlock(await buildRawLogBlock(10), 24);
           block[0] = type.charCodeAt(0);
           const sut = loadReftable;

           // Act
           const result = await sut(buildTableWithoutLogPosition([block]), inflateAt);

           // Assert
           expect(result.logBlocks).toEqual([]);
         });
       });

       describe('When it holds no block at all', () => {
         it('Then it holds no log block', async () => {
           // Arrange
           const sut = loadReftable;

           // Act
           const result = await sut(buildTableWithoutLogPosition([]), inflateAt);

           // Assert
           expect(result.logBlocks).toEqual([]);
         });
       });
     });
   ```

   Measured: the 6 tests of the first describe are RED (the entries are missing, or nothing is refused, because the table is taken for an empty one); the 4 tests of the second are GUARD, they yield no
   logs before and after.
3. GREEN — the fix above. With it, all the unit tests under `test/unit/domain/refs` and `test/unit/application` pass unchanged.
4. GUARD — `reftable-ref-storage-interop.test.ts` and the rows of parts 2 and 3: they pass before and after.
5. REFACTOR — the comment of `logBlocks`. `collectLogBlocks` was long before this part: do not restructure it here.

### Gate

```bash
npx vitest run test/unit/domain/refs test/unit/application/primitives/load-reftable-stack.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-reflog-interop.test.ts test/integration/reftable-ref-storage-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/domain/refs/reftable/reftable-log.ts test/unit/domain/refs/reftable/reftable-log.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(reftable): read the entries of a table that holds logs only, as git does`


## Part 5 — a reftable log record keeps its bytes

### Context

- `src/domain/refs/reftable/reftable-log.ts` — private decodeLogData(bytes, offset, digestLength)
- `src/domain/refs/reftable/reftable-writer.ts` — private encodeLogData(entry), in the section "Log record grammar"
- `test/fixtures/refs/reftable-writers.ts` — the type LogRecordEntrySpec and the fixture's own encodeLogData
- `test/unit/domain/refs/reftable/*.ts` — four files: reftable-log.test.ts, reftable-writer.test.ts, reftable-writer.properties.test.ts, arbitraries.ts
- `test/unit/application/primitives/reftable-transaction.test.ts`
- `test/integration/raw-reflog-interop.test.ts`

Nothing new is exported.

decodeLogData calls decode three times: name, email, message. Each becomes decodeEscapingInvalid. decode is then unused in that file: the import goes.
encodeLogData calls encode three times: nameBytes, emailBytes, messageBytes. Each becomes encodeEscaped. encode stays imported: encodeLogKey, which holds a
ref name, keeps it. In splitLogKey, decodeSafeRefName stays too.

The two are then exact inverses, so a compaction, a reflog delete or expire, a stash drop and a rename copy a record git wrote without
knowing it. All of them reach encodeLogData: mergeSegment, applyReflogReplaceRecords, applyReflogMergeRecords and applyReflogCopyRecords in
src/application/primitives/reftable-transaction.ts, which this part does not edit.

Lengths. The varints of encodeLogData are taken from the encoded arrays, so they follow. canonicaliseLogMessage strips trailing line feeds, refuses an embedded
one and adds one: an escape is never a line feed. readReflog of the reftable store strips one final line feed: right for the same reason. skipLogData counts bytes and
decodes nothing.

Not fixed by this part: applyReflogReplaceRecords still trims the entries it copies, so an entry that ends in U+00A0 or starts with U+FEFF loses it until
part 6.

Test helpers. reftable-log.test.ts: entrySpec(overrides), buildReftableLogBlock({ records }, deflate), buildLogOnlyReftable([block]), loadReftable(bytes, inflateAt).
reftable-writer.test.ts: identityDeflate (the log block stays readable in the output), baseOptions(), makeLogs(n), oid(fill). reftable-transaction.test.ts:
liveLog(name, updateIndex, message), liveRef(name, id, updateIndex), buildFixtureTable(ctx, refs, logs, min, max), writeReftableFiles(ctx, dir, tables), commonReftableDir(ctx),
withReftableStorage(ctx), packReftableStack(ctx, gitDir). arbitraries.ts: private arbLogMessage() and arbLogEntry(hashId) draw text.

### TDD steps

1. RED — `raw-reflog-interop.test.ts`: `BACKENDS` becomes `['files', 'reftable']`. On the reftable backend the 7 writers, the 6 rewriters and the 2 readers are
   RED: git reads `ef bf bd` in tsgit's stack, or tsgit returns U+FFFD. Each rewriter deletes in, or writes again, the raw log itself.
2. RED — the same suite, the compaction over raw logs: add this line to `COMPACTED`. Fails on the bytes: part 4 already keeps every entry.

   ```ts
     { label: 'raw bytes in its logs', seed: inManyTables(seedLogs) },
   ```

   GUARD — a new describe: the previous checkout names the branch the list shows, today and after. It pins a refusal, because tsgit cannot look
   up a raw name that git wrote in a reftable: names are out of scope, and `checkout -` on such a branch refuses `PATHSPEC_NO_MATCH` today.

   ```ts
     describe.skipIf(!POSIX)('Given git left a branch whose name is not UTF-8', () => {
       describe('When tsgit is asked for the previous checkout', () => {
         it('Then the name it reports is the one the branch list shows', async () => {
           // Arrange
           const dir = initRepo('reftable');
           seedHistory(dir);
           const name = `"$(printf 'caf\\351')"`;
           shell(dir, `git checkout -q -b ${name} && git checkout -q main`);

           // Act
           const result = await withRepository(dir, async (repo) => ({
             listed: (await repo.branch.list()).branches.map((branch) => branch.name),
             refusal: await repo.branch.delete({ name: '@{-1}' }).then(
               () => undefined,
               (err: unknown) => (err as { readonly data: unknown }).data,
             ),
           }));

           // Assert
           expect(result.listed).toContain('refs/heads/caf\uFFFD');
           expect(result.refusal).toEqual({ code: 'BRANCH_NOT_FOUND', name: 'refs/heads/caf\uFFFD' });
         });
       });
     });
   ```

3. RED — `reftable-log.test.ts`, near "Given a log record with log_type 1 (full entry)": three rows (`it.each`), a raw byte in the name alone, the email alone, the message
   alone; the decoded field holds the escape. Let `name`, `email` and `message` of `LogRecordEntrySpec` be `string | Uint8Array`, and pass an array through
   unencoded, so the bytes on disk do not come from the codec under test. Fails: U+FFFD.
4. RED — the same place: a message whose bytes are `ef bb bf 62` decodes to `'\uFEFFb'`. Fails: `'b'`, the plain decoder drops the BOM.
5. GREEN — `decodeLogData`.
6. RED — `reftable-writer.test.ts`, near "Given a log record whose message has an embedded newline": with `identityDeflate`, three rows, one field each. The output contains
   the length, then the bytes: message `caf\uDCE9` gives `05 63 61 66 e9 0a`; name `J\uDCE9` gives `02 4a e9`; email `a\uDCE9@x` gives `04 61 e9 40 78`.
   Fails: the lengths are 7, 4 and 6 and the bytes `ef bf bd`. This row pins that the varint counts bytes.
7. RED — `arbitraries.ts`: `arbLogMessage` draws `fc.uint8Array({ maxLength: 40 })` without `0a`; the name and the email draw 1 to 20 bytes without
   `00 0a 0d 3c 3e`; each is mapped through `decodeEscapingInvalid`. The property "Then every ref and log record round-trips modulo the documented
   canonicalisation" (200 runs) then covers any byte. Fails: the writer still stores `ef bf bd`.
8. GREEN — `encodeLogData`.
9. GUARD at this step — `reftable-transaction.test.ts`, near "Given a reftable stack with two tables": two tables, `liveLog` of one ref with `caf\uDCE9` in the older
   one, another ref's log in the newer one. When `packReftableStack` merges them, one table is left and the first log still reads `caf\uDCE9`. It passes because steps 5
   and 8 landed; it kills a merge that would decode another way.
10. REFACTOR — none expected.

### Gate

```bash
npx vitest run test/unit/domain/refs test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/integration/raw-reflog-interop.test.ts test/integration/reftable-ref-storage-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/domain/refs/reftable test/fixtures/refs/reftable-writers.ts test/unit/domain/refs/reftable test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(reftable): keep the bytes of a log record that is not UTF-8 through every rewrite`

## Part 6 — git's folding rule, and none for a copied entry

### Context

- `src/domain/reflog/reflog-format.ts` — sanitizeReflogMessage(message), after parseReflogLenientBytes
- `src/application/primitives/reftable-transaction.ts` — private applyReflogReplaceRecords(stack, update, baseIndex, logs)
- `test/unit/domain/reflog/reflog-format*.test.ts` — two siblings
- `test/unit/application/primitives/reftable-transaction.test.ts`
- `test/integration/raw-reflog-interop.test.ts`

sanitizeReflogMessage keeps its signature. It is exported from the domain's reflog barrel already. No new export.

git's rule: each run of space, tab, CR and LF becomes one space, and none is left at either end. Vertical tab, form feed, U+00A0, U+3000 and a leading U+FEFF are text.
Today:

~~~ts
/** Collapse CR/LF to spaces and trim — defends the reflog's one-line invariant. */
export function sanitizeReflogMessage(message: string): string {
  return message.replace(/[\r\n]+/g, ' ').trim();
}
~~~

After:

~~~ts
const REFLOG_WHITESPACE_RUN = /[ \t\r\n]+/g;
const EDGE_SPACE = /^ | $/g;

/** git's one-line rule: a run of space, tab, CR and LF becomes one space, and none is left at either end. */
export function sanitizeReflogMessage(message: string): string {
  return message.replace(REFLOG_WHITESPACE_RUN, ' ').replace(EDGE_SPACE, '');
}
~~~

The rule is for a message tsgit writes. Its three callers today: commitRefUpdate in src/application/primitives/record-ref-update.ts (keep), maybeAppendReflog in the
reftable transaction (keep), and applyReflogReplaceRecords, which rewrites entries that are only copied. That third call goes: the record takes
entry.message as it is. The files backend never folded there, and git does not.

One effect to pin: writeReflog(ctx, ref, entries) with a line feed inside a message is now refused on the reftable backend by canonicaliseLogMessage: code
INVALID_REFTABLE, check record-overrun, reason holding "embedded newline". The files backend already refuses it, with INVALID_REFLOG_ENTRY. No tsgit
command does that: they copy entries they read, and a read entry has no line feed.

Measured on a prototype: no existing unit test pins the old rule, and the whole unit project stays green after the change.

### TDD steps

1. RED — `raw-reflog-interop.test.ts`: add the rows below and put `...FOLDED, ...COPIED` in the list.
   - `FOLDED`, both backends: RED, except "a message with spaces and line breaks", a GUARD: the old rule already gives `lead trail`.
   - `COPIED`: RED on reftable (`n` and `b` are left), GUARD on files, which copies `raw`. Each row deletes in the same log as the entry it checks.

   ```ts
   const FOLDED: ReadonlyArray<Row> = [
     updateRefRow('a message with a run of spaces and a tab', 'a  b\\tc', 'a  b\tc'),
     updateRefRow('a message between a vertical tab and a form feed', '\\013a\\014', '\u000Ba\u000C'),
     updateRefRow('a message ending in U+00A0', 'n\\302\\240', 'n\u00A0'),
     updateRefRow('a message ending in U+3000', 'i\\343\\200\\200', 'i\u3000'),
     updateRefRow('a message starting with U+FEFF', '\\357\\273\\277b', '\uFEFFb'),
     updateRefRow(
       'a message with spaces and line breaks',
       '  lead\\r\\n\\ntrail \\t ',
       '  lead\r\n\ntrail \t ',
     ),
     commitRow('a commit whose subject holds a run of spaces and a tab', 'a  b\tc', 'a  b\tc'),
   ];

   const copiedRow = (label: string, octal: string): Row => ({
     label,
     shell: true,
     seed: (dir) => {
       seedHistory(dir);
       shell(dir, `git update-ref -m "$(printf '${octal}')" refs/heads/side main`);
       git(dir, 'update-ref', '-m', 'last', 'refs/heads/side', 'main~1');
     },
     ...DELETE_IN_SIDE,
   });

   const COPIED: ReadonlyArray<Row> = [
     copiedRow('a reflog delete beside an entry ending in U+00A0', 'n\\302\\240'),
     copiedRow('a reflog delete beside an entry starting with U+FEFF', '\\357\\273\\277b'),
   ];
   ```

2. RED — `reflog-format.test.ts`, describe "sanitizeReflogMessage", in the existing `it.each` table, one row per character:

   | Message | Expected | Today |
   |---|---|---|
   | `'a  b'` | `'a b'` | kept |
   | `'a\tb'` | `'a b'` | kept |
   | `'\u000Ba'` | unchanged | `'a'` |
   | `'a\u000C'` | unchanged | `'a'` |
   | `'n\u00A0'` | unchanged | `'n'` |
   | `'i\u3000'` | unchanged | `'i'` |
   | `'\uFEFFb'` | unchanged | `'b'` |

   GUARD, same table: the four existing rows (LF, CR, CRLF, padding), and `' \t\r\n'` giving `''`.
3. RED — `reflog-format.properties.test.ts`, 100 runs, over strings drawn from space, tab, CR, LF, VT, FF, U+00A0, U+3000, U+FEFF, `a` and `\uDCE9`: the result holds no tab, CR, LF, double
   space or edge space; and the result without its spaces equals the message without space, tab, CR and LF. Fails: the old rule keeps a tab and trims U+00A0.
   GUARD beside it: folding twice equals folding once.
4. GREEN — `sanitizeReflogMessage`.
5. RED — `reftable-transaction.test.ts`, near "Given a ref updated twice, each carrying a reflog entry": `reflogReplace` with entries whose messages are `'n\u00A0'`, `'\uFEFFb'` and
   `'a  b\tc'`; `createReftableRefStore(ctx).readReflog(name)` returns the three unchanged. Before step 4 only the third survived; at this step only the first two do:
   the third is folded to `'a b c'`.
6. RED — the same place: `reflogReplace` with the message `'a\nb'` rejects with the data above. Fails: it is folded to `a b` and written.
7. GREEN — `message: entry.message` in `applyReflogReplaceRecords`.
8. REFACTOR — the comment of `applyReflogReplaceRecords` says that an entry is copied as it is.

### Gate

```bash
npx vitest run test/unit/domain/reflog test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/record-ref-update.test.ts test/unit/application/primitives/reflog-store.test.ts test/integration/raw-reflog-interop.test.ts test/integration/reflog-interop.test.ts test/integration/reflog-writers.test.ts
npm run check:types
./node_modules/.bin/biome check src/domain/reflog/reflog-format.ts src/application/primitives/reftable-transaction.ts test/unit/domain/reflog/reflog-format.test.ts test/unit/domain/reflog/reflog-format.properties.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(reflog): fold the white space of a message as git does, and never in a copied entry`

## Part 7 — a reftable message is cut at 2,048 bytes

### Context

- `src/domain/refs/reftable/reftable-writer.ts` — new cutLogMessage, right after canonicaliseLogMessage
- `src/application/primitives/reftable-transaction.ts` — private maybeAppendReflog(ctx, loggable, logs, name, updateIndex, identity, reflog)
- `test/unit/domain/refs/reftable/reftable-writer*.test.ts` — two siblings: the example suite and the properties suite
- `test/unit/application/primitives/reftable-transaction.test.ts`
- `test/integration/raw-reflog-interop.test.ts`

**Public surface: INTERNAL.** cutLogMessage is exported from its module for the transaction and its test only, like canonicaliseLogMessage. It does not join
src/domain/refs/index.ts: no gate moves.

git folds first, then cuts at half its block size. The cut counts bytes and may split a character, whose first bytes stay as stray bytes. The files backend keeps the
message whole. DEFAULT_BLOCK_SIZE is 4096, exported from the same module.

~~~ts
/** git keeps at most half a block of a log message. */
const MAX_LOG_MESSAGE_BYTES = DEFAULT_BLOCK_SIZE / 2;
const MAX_UTF8_BYTES_PER_UNIT = 3;

/** The first 2,048 bytes of the message; a character split by the cut keeps its first bytes, each as an escape. */
export function cutLogMessage(message: string): string {
  if (message.length * MAX_UTF8_BYTES_PER_UNIT <= MAX_LOG_MESSAGE_BYTES) return message;
  const bytes = encodeEscaped(message);
  if (bytes.length <= MAX_LOG_MESSAGE_BYTES) return message;
  return decodeEscapingInvalid(bytes.subarray(0, MAX_LOG_MESSAGE_BYTES));
}
~~~

The first return spares the encoding of a common subject. Its boundary changes no result, so a mutant that only turns it off is equivalent: note it for the triage, add no
directive.

In maybeAppendReflog the entry's message becomes cutLogMessage(sanitizeReflogMessage(reflog.message)). The transaction already imports DEFAULT_BLOCK_SIZE from the writer
module: add the name there. Not in applyReflogReplaceRecords: a copied entry is not cut.

The final line feed that canonicaliseLogMessage adds comes after the cut, so a full record's message is 2,049 bytes long on disk, as git's.

### TDD steps

1. `raw-reflog-interop.test.ts`: add the rows below and `...LONG` to the list.
   - RED on reftable: 2,040 × `x` + 20 × `é`; 2,041 × `x` + 20 × `é`; 2,049 × `x`; 2,047 × `x`, two spaces, `yy`. tsgit keeps them whole.
   - GUARD on reftable: 2,048 × `x`. git keeps it whole.
   - GUARD on files: all five. Neither tool cuts there, and part 6 folds the fifth.

   ```ts
   const longRow = (label: string, message: string): Row => ({
     label,
     seed: seedHistory,
     theirs: (dir) => git(dir, 'update-ref', '-m', message, 'refs/heads/side', 'main'),
     ours: moveSide(message),
   });

   const LONG: ReadonlyArray<Row> = [
     longRow('a message cut between two characters', 'x'.repeat(2040) + '\u00E9'.repeat(20)),
     longRow('a message cut inside a character', 'x'.repeat(2041) + '\u00E9'.repeat(20)),
     longRow('a message of 2,048 bytes', 'x'.repeat(2048)),
     longRow('a message of 2,049 bytes', 'x'.repeat(2049)),
     longRow('a message whose folded space is byte 2,048', `${'x'.repeat(2047)}  yy`),
   ];
   ```

2. RED — `reftable-writer.test.ts`, a new describe near "Given a log message with an embedded newline", `sut = cutLogMessage`. Fails: the function does not exist.

   | Message | Expected |
   |---|---|
   | 2,047 × `x`, 2,048 × `x` | unchanged |
   | 2,049 × `x` | 2,048 × `x` |
   | 2,041 × `x` + 20 × `é` | 2,041 × `x` + 3 × `é` + `'\uDCC3'`: 2,048 bytes |
   | 682 × U+3000 (2,046 bytes) | unchanged |
   | 683 × U+3000 (2,049 bytes) | 682 × U+3000 + `'\uDCE3\uDC80'` |
   | `'\uD800'` + 682 × `x` | unchanged: a short message is returned as it is, not decoded again |

3. RED — `reftable-writer.properties.test.ts`, 100 runs, over messages decoded from up to 4,096 arbitrary bytes (`size: 'max'`): `encodeEscaped(cutLogMessage(m))` is
   `encodeEscaped(m).subarray(0, 2048)`: a prefix, at most 2,048 bytes, whole when shorter. Fails: no function.
4. GREEN — `cutLogMessage`.
5. RED — `reftable-transaction.test.ts`, near "Given a reflogOnly update with no ref-set anywhere in the transaction": an update whose message is 2,047 × `x`, two spaces, `yy` reads back
   as 2,047 × `x` and one space. It pins fold, then cut. Fails: 2,050 characters. GUARD beside it: a `reflogReplace` entry of 2,049 × `x` is kept whole; it is a copy.
6. GREEN — the call in `maybeAppendReflog`.
7. REFACTOR — none expected.

### Gate

```bash
npx vitest run test/unit/domain/refs test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/integration/raw-reflog-interop.test.ts test/integration/reftable-ref-storage-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/domain/refs/reftable/reftable-writer.ts src/application/primitives/reftable-transaction.ts test/unit/domain/refs/reftable/reftable-writer.test.ts test/unit/domain/refs/reftable/reftable-writer.properties.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(reftable): cut a reflog message at 2,048 bytes, as git does`

## Part 8 — docs, ledger and API report

### Context

Docs only: it lands after the code it documents.

- `docs/design/*.md` — reflog.md, ports-and-adapters.md and reftable-ref-storage.md
- `docs/understand/*.md` — design-decisions.md and security.md
- `docs/use/**/*.md` — errors.md, commands/reflog.md, commands/stash.md, primitives/update-ref.md, primitives/internals.md
- `docs/known-divergences.md`
- `reports/api.json` — generated

| File | Where | Change |
|---|---|---|
| design/reflog.md | section 4, "Port addition", its code block and adapter table; the sentence on appendReflog and appendUtf8 in 5.1 | the member is append(path, bytes); the memory row joins the stored bytes; appendReflog encodes the line, an escape as its byte |
| design/reflog.md | the file tree, the slice list, the port contract line and the table row for ruling 060 | name the current member |
| design/ports-and-adapters.md | the memory adapter's bullet on write, "writeUtf8, writeStream and appendUtf8 delegate to it" | append |
| design/reftable-ref-storage.md | the table of shapes the spec permits, row "log-only files", which says "none seen", "files with .log extension" and dispatch on the footer | git 2.56.1 writes them as .ref tables: first block a log block, `log_position` 0, block length counting the file header. The obligation becomes: look at the type of the first block when `log_position` is 0 |
| understand/design-decisions.md | "Reflog (Phase 17.1)" | the line on ruling 060 stays as history; add a line for R-1513, which replaces the member |
| understand/security.md | the bullet "Writes", the list of refused surfaces | append |
| use/errors.md | the row PERMISSION_DENIED, the list of non-exclusive writes | append |
| use/commands/reflog.md | "Behaviour" | new bullet, see below; "Rewrite byte form" stays true on both backends |
| use/commands/stash.md | the bullet "Subjects in messages" | its last sentence says that a stray byte reads as U+FFFD in the reflog: it now reads as its raw byte escape |
| use/primitives/update-ref.md | "Reflog entries" | new bullet, see below |
| use/primitives/internals.md | the entry of record-ref-update.ts ("sanitises the message") and the paragraph on readReflogLenient ("every reflog rewrite … carries raw bytes end to end") | folds by git's rule, writes an escape as its byte; the reftable backend keeps the bytes too, through the escapes |
| known-divergences.md | the "(reflog)" row that starts "A reflog message keeps runs of whitespace and tabs" | keep the second half only |

The text to add, in the words of each page:

- reflog.md: message, name and email hold a byte that is not UTF-8 as its raw byte escape, on both backends; link to log.md, section "Commit text", which explains it and shows how to
  encode it. An entry read from a files log also carries raw.
- update-ref.md: a run of space, tab, CR and LF in reflogMessage becomes one space, none is left at either end, and other white space is kept. A raw byte escape is written as its byte. On the
  reftable backend the message is cut at 2,048 bytes, which may split a character.

The ledger holds no row about a table of logs only (checked): there is nothing to remove for part 4.

The ledger row after the edit: "(reflog)" After leading blank lines, cherry-pick, rebase and stash push write an empty subject, pinned against git 2.56.1; the locus is subjectLine at the
callers; the example keeps its second line only. The first half (runs of white space) is fixed and leaves.

Do not edit RULINGS.md, BACKLOG.md, the other design documents that name the old member (they are records of their own change), nor perf/baseline.json.

### TDD steps

No test: no code changes. In place of RED and GREEN:

1. CHECK (fails now) — `git grep -n appendUtf8 -- docs/use docs/understand docs/design/reflog.md docs/design/ports-and-adapters.md` prints lines. After the edit, only the ruling-060 line of
   `design-decisions.md` is left.
2. CHECK (fails now) — `git grep -n "reads as .U+FFFD. in the reflog" -- docs/use` prints the line of `stash.md`. After the edit, nothing.
3. Edit the pages. Short sentences; no word on how it was before, except in the ledger and the rulings line.
4. `npm run docs:json`, then commit `reports/api.json` with the pages. The diff is large: the generator renumbers its ids. Check that it holds `"name": "append"` and no `appendUtf8`.
5. GUARD — `npm run check:doc-coverage` passes before and after: no command page is added or removed. Every new link points to a heading that exists.

### Gate

```bash
npm run docs:json
npm run check:doc-coverage
npm run check:spelling
npm run check:types
```

### Commit

`docs(reflog): describe raw bytes, folding and the cut in reflog messages, and the byte append`
