# Design — integration-temp-root-per-run

> Brief: stop the integration tests from leaving temp git repos behind, by giving each Vitest run one temp root that is removed at the end, and swept later when the run was killed.
> Status: draft → self-reviewed ×2 → accepted

## Context

Every suite calls `mkdtemp(path.join(os.tmpdir(), …))` and removes its own directories. Two holes let them pile up: a test that never removes them, and a removal that is skipped because the test failed or the process was killed. Measured on 2026-12-28: 8,572 `tsgit-*` directories and 4.26 M files after 8 days.

```
today                                 after
$TMPDIR/                              $TMPDIR/
  tsgit-gc-wt-link-live-peer-a1B2c3     tsgit-run-74035-Qh2GiF/          <- run A, removed at its end
  tsgit-gc-dup-…                          tsgit-gc-wt-link-live-peer-a1B2c3
  tsgit-notes-interop-last.txt            tsgit-notes-interop-last.txt
  … forever                             tsgit-run-81200-x9Kq2L/          <- run B, another worktree
```

What constrains the design:

- `vitest.config.ts` has five projects, each with `extends: true`. Array options are inherited, so a root-level `globalSetup` reaches every project.
- `test/integration/interop-helpers.ts` derives `ISOLATED_HOME`, `IDENTITY_DIR` and `GIT_CEILING_DIRECTORIES` from `os.tmpdir()` (R-337 fixes the isolated home as a non-existent path under it).
- `test/bench/support/fixture-prune.ts` already holds `isProcessAlive`, with the rule needed here: only the "no such process" error means dead.
- The bench fixture cache (`cacheRoot()`) lives under `XDG_CACHE_HOME` or `~/.cache`, not under `os.tmpdir()`. It is not affected.
- Vitest's coverage thresholds and Stryker's `mutate` cover `src/` only. `tooling/` is under neither, so its tests are the only guard.

## Requirements

1. After `vitest run` ends, passed or failed, no path created under `os.tmpdir()` by a test of `vitest.config.ts` remains.
2. One process creates exactly one root, whatever the number of projects selected.
3. After a killed run, the next run removes the killed run's root.
4. A run never removes a root whose process is alive, a root of another account, or anything reached through a symlink.
5. A removal that fails is reported with its path and reason. It does not change the verdict of the tests.
6. The environment is put back at teardown, so a watch-mode restart works.

## Design

### Files

| File | Role |
|---|---|
| `tooling/process-liveness.ts` (new) | `ProcessLiveness` and `isProcessAlive`, moved unchanged from `fixture-prune.ts`; that file imports them |
| `tooling/temp-run-root.ts` (new) | name grammar, dead-root selection, create, remove, sweep, environment switch |
| `tooling/vitest-temp-root.setup.ts` (new) | the `globalSetup` default export; wiring only |
| `vitest.config.ts` | `globalSetup: ['./tooling/vitest-temp-root.setup.ts']` at the root level |
| `vitest.stryker.config.ts` | header comment only: why the root is absent there |
| `package.json` | the three new files in wireit `files` of `test`, `test:integration`, `test:posix-integration`, `test:win-integration`, `test:parity`. `test:unit` and `test:coverage` already list `tooling/**/*.ts` |

`isProcessAlive` moves because importing it from `fixture-prune.ts` would load the fixture generator in every Vitest start. New modules use `.ts` specifiers: `fixture-prune.ts` is also loaded by Node's own type stripping.

### Flow

```
globalSetup(project)
  project is not the root project ──> return, nothing to tear down
  sweep dead roots in os.tmpdir()        failure: warn, go on
  mkdtemp(<os.tmpdir()>/tsgit-run-<pid>-)
  TMPDIR = TMP = TEMP = root
  return teardown:
      restore the three variables        (delete the ones that were unset)
      remove the root                    failure: throw, vitest prints it
```

```ts
export default async (project: TestProject): Promise<(() => Promise<void>) | undefined> => {
  if (!project.isRootProject()) return undefined;
  const base = os.tmpdir();
  await sweepDeadRunRoots(base);
  const root = await createRunRoot(base);
  const restoreEnv = redirectTempDir(root);
  return async () => {
    restoreEnv();
    await removeRunRoot(root);
  };
};
```

The environment is restored first, so a failed removal cannot leave it pointing at a half-removed root.

### How often `globalSetup` runs (vitest 4.1.11, three-project probe)

| Invocation | Setup calls | Roots without a guard | Roots with the `isRootProject()` guard |
|---|---|---|---|
| `vitest run` | a, b, c, then root | 4, each nested in the one before | 1 |
| `vitest run --project a` | a, then root | 2, nested | 1 |
| single-project config, forks or threads | root | 1 | 1 |
| `vitest list` | a, b, c, then root | not measured | 1, removed |
| no matching test file | none | 0 | 0 |
| watch, test file edited | not called again | — | same root |
| watch, config file edited | teardown, then setup again | — | first root removed, new one created |

Vitest always adds the root project to the set it initialises, and initialises all of them before any worker starts. It tears down when the run closes, after the last test file of every project. So the guard gives one root per process, for its whole life.

The last row needs the environment restore. Without it the second setup failed: `ENOENT … mkdtemp '<tmp>/run-29704-JpnL7w/run-29704-XXXXXX'`.

### Which roots are dead

A directory entry of `os.tmpdir()` is removed only if all of these hold:

1. Its name matches `^tsgit-run-(?<pid>[1-9]\d*)-[A-Za-z0-9]{6}$`.
2. It is a real directory. `Dirent.isDirectory()` is false for a symlink (probed).
3. It belongs to this account (`lstat().uid` equals `process.getuid()`; skipped on Windows, where the temp directory is per account). An entry that disappears before the `lstat` was swept by another run and is skipped.
4. `isProcessAlive(pid)` is false.

| `process.kill(pid, 0)` | Meaning | Verdict |
|---|---|---|
| returns | alive | keep |
| `EPERM` (pid 1) | alive, other account | keep |
| "no such process" (pid 99999999) | dead | remove |
| `ERR_INVALID_ARG_TYPE` (pid 2147483648) | not a pid | keep |

- **Reused pid.** The root is kept until the new owner of the pid exits. The error is on the safe side and bounded, so there is no age rule: an age rule could remove the root of a long watch session.
- **Pid reused between the check and the removal.** The new run creates another name (random suffix), so the removal still hits only the dead root.
- **Two sweeps on one root.** Three concurrent `fs.rm` calls on a 2,000-file tree all resolved and left nothing, three times out of three. In the second step (see below) the two runs can meet too: `chmod -R` fails as soon as the other run deletes an entry under it. Two removals of a root with 2,000 directories and one of mode 0 hit this in 92 of 120 calls. `rm -rf` ran anyway and none failed, 0 of 420 calls over all shapes and up to eight at once, and no root was left. So a failed `chmod` alone is not an error. 40 rounds of two and of four bare `rm -rf` on one tree did not fail either (macOS).
- **Assumption.** Processes that share a temp directory share a pid namespace. A container that mounts the host's temp directory would break this. No script or workflow in the repo does it.

### Removing a root

`fs.rm(root, { recursive, force, maxRetries: 10, retryDelay: 100 })`, the values `fixture-scratch.ts` uses. The retries cover a file still open on Windows and a child still writing: with a shell loop writing into the tree, the removal ended after 405 ms.

Two shapes the suites really build defeat `fs.rm` when a killed run leaves them (Node 22.22 and 26.15, macOS):

| Shape | `fs.rm` | `rm -rf` | `chmod -R u+rwX` then `rm -rf` |
|---|---|---|---|
| directory with mode 0 or 555 | `EACCES` | fails | removed |
| path longer than `PATH_MAX` (`mv-interop.test.ts:723`) | `ENAMETOOLONG` | removed | removed |

Without a second step such a root would never go away and every later run would warn. So on POSIX a failed `fs.rm` is followed by `chmod -R u+rwX` and `rm -rf`, called with an argument array. `rm -rf` runs whatever `chmod` answers. When `chmod` failed and `rm` exited 0, an `lstat` of the root decides: only `ENOENT` is a success, because `rm -rf` can exit 0 on a root it cannot reach (macOS). `chmod -R` did not change the mode of a file or a directory outside the tree that a symlink inside named. If `rm` fails too, the error is thrown with the first one as its `cause`, and its message also gives the reason of a failed `chmod`. On Windows the first error is thrown.

Cost: `fs.rm` took 1.4 to 1.7 s for 40,000 files at load 25. A teardown of 13 s ran to its end in `vitest run`; Vitest's 10 s `teardownTimeout` did not cut it.

### When removal fails, and when a run is killed

| Event | Exit code | Root |
|---|---|---|
| teardown throws, tests green | 0, and Vitest prints `error during close Error: …` | left, swept by the next run |
| `SIGINT` | 130 | left, swept by the next run |
| `SIGTERM` | 143 | left, swept by the next run |
| `SIGKILL` | 137 | left, swept by the next run |

After each signal the test worker was still running, with parent pid 1. It may write into a root being swept. Its run is already dead, and the retries absorb the writes. No signal handler is added: the sweep covers all three signals.

### What moves inside the root

`ISOLATED_HOME`, `IDENTITY_DIR` and `GIT_CEILING_DIRECTORIES` are computed at import in the worker, after the switch, so they follow it together. The assertion at `interop-env-hardening.test.ts:121` compares with `os.tmpdir()` and still holds. `IDENTITY_DIR` is written once per worker, so nothing needs the old copy.

Proved by running the real suites with a throwaway config that adds the switch: 13 files, all green. They include the ones that depend on the location or its length: `interop-env-hardening`, `pathspec-length`, `mv`, `ownership-trust-gate`, `repository-format-acceptance`, `commit-signing`, `tree-diff-corrupt`, `node-file-system`, `fixture-generator`, `fixture-prune` and `bench-warmup-throw`. `add-embedded-repository` was green with only `TMPDIR` lengthened. `fsck-interop` sets its own ceiling from the same `os.tmpdir()` call and was not run.

- Paths grow by about 24 characters. GnuPG homes already use `/tmp` directly because of the socket length limit, and are removed by their suites.
- `tsgit-notes-interop-<slug>.txt` files have fixed names, so two worktrees write the same path today. They no longer do.
- Windows reads `TEMP`, then `TMP`. Setting all three variables needs no platform branch. The longer path was not tested on Windows; the `unit` and `win-integration` CI jobs are the check.

### The two defects of the brief

The root removes what both leave behind. One run of `maintenance-interop.test.ts`, all green, left 62 directories and 6 MB. That includes sites the brief does not list (the pairs built at `:2211`, `:2257` and `:2303`). The removal-as-last-statement shape occurs 71 times in that file and 322 times in 79 integration files. A local fix would only lower the disk used during the run, by 6 MB here.

### Hook samples: measured and dropped

200 `git init`, two rounds, load about 25:

| Variant | Time | Files per repo | KB per repo |
|---|---|---|---|
| default | 3.3 s, 3.0 s | 18 | 80 |
| `--template=` | 3.8 s, 3.7 s | 2 | 8 |
| `GIT_TEMPLATE_DIR=<empty>` | 4.1 s, 4.6 s | 2 | 8 |
| `-c init.templateDir=` | 3.0 s, 3.1 s | 2 | 8 |

It saves 16 files per repo and no time. It also removes `.git/hooks` and `.git/info`, which suites write into without creating them (55 lines write under `info/`). The files no longer outlive the run, so the gain does not pay for the audit.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | How to get one root per process | (a) root-level `globalSetup` guarded by `project.isRootProject()` · (b) a process-wide flag · (c) a wrapper script that sets `TMPDIR` before Vitest | (a) | One line on a public API, probed for every invocation. (b) adds shared mutable state for the same result. (c) is bypassed by `npx vitest run`, which the part gate uses. Trade-off: one-root-per-process -> root-project-guard. Basis: BRIEF, PRINCIPLE(KISS). |
| 2 | When a root is dead | (a) "no such process" only, no age rule · (b) the same plus removal after N hours · (c) age only | (a) | (b) and (c) can remove a live watch session. (a) can only keep a dead root for longer. Trade-off: reused-pid -> keep. Basis: PRINCIPLE(a dead-process check must never hit another live run), CODE(`isProcessAlive`). |
| 3 | Where the liveness check lives | (a) move it to `tooling/process-liveness.ts` · (b) import it from `fixture-prune.ts` · (c) copy it | (a) | (b) loads the fixture generator at every start. (c) duplicates a safety rule. Trade-off: shared-check-location -> small-module. Basis: PRINCIPLE(DRY). |
| 4 | A root `fs.rm` cannot remove | (a) on POSIX, `chmod -R` then `rm -rf` · (b) report and leave it | (a) | Both shapes come from existing suites and would leave a root for ever, with a warning at each run. Trade-off: unremovable-root -> second-step. Basis: BRIEF, PRINCIPLE(cleanup matters). |
| 5 | Does a failed cleanup fail a green run | (a) no: teardown throws and Vitest prints it, the sweep warns · (b) set `process.exitCode` | (a) | The tests did pass, and the next run retries. The error is printed, not swallowed. Trade-off: cleanup-failure-verdict -> print-not-fail. Basis: PRINCIPLE(no swallowed exceptions), CODE(`removeSync` in `fixture-scratch.ts`). |
| 6 | Stryker config | (a) leave it out, say why in its header · (b) add the `globalSetup` | (a) | Unit suites account for 104 of 2,268 leftover entries and 49 of 33,299 files. That does not pay for a change in the worker host. A Stryker leak therefore stays outside the sweep. Trade-off: stryker-temp-root -> leave-out. Basis: PRINCIPLE(avoid config changes that alter worker behaviour). |
| 7 | Bench and perf configs | (a) leave both out · (b) add to bench · (c) add to both | (a) | No perf test uses a temp directory. No `tsgit-bench*` directory was found. In bench, a deeper path adds one directory lookup to each call on a scratch repo, which can shift a series (reasoned, not measured), and its config loads files natively (R-913). Trade-off: bench-temp-root -> leave-out. Basis: R-913, PRINCIPLE(YAGNI). |
| 8 | Defects 1 and 2 in `maintenance-interop.test.ts` | (a) no local edit, the root covers them · (b) track every directory in that file's `tmpDir` helper and remove them in one `afterAll` | (a) | The gain of (b) is 6 MB during the run. If the owner wants it, it is about six lines and covers all 62 directories. Trade-off: in-run-leftovers -> root-only. Basis: BRIEF (wanted design), PRINCIPLE(KISS). |
| 9 | Hook samples | (a) drop the idea · (b) `GIT_TEMPLATE_DIR` in the shared environment | (a) | No time saved, and two directories suites rely on disappear. Trade-off: init-template -> keep-default. Basis: BRIEF ("measure first"), measurement above. |
| 10 | Leftovers from before this change | (a) out of the code, one manual command in the PR text · (b) the sweep also removes old `tsgit-*` entries | (a) | Those names carry no pid, so nothing proves their run is dead. Trade-off: unowned-leftovers -> manual. Basis: PRINCIPLE(a dead-process check must never hit another live run). |

## Test strategy

Unit, `tooling/test/unit/temp-run-root.test.ts`, each in its own `mkdtemp` base with an injected `ProcessLiveness`:

- Name grammar, one row per rejection: other prefix, pid 0, leading zero, no suffix, short suffix, trailing text. No property test: there is no round trip, and the example table covers the grammar.
- Selection, one row per guard, each failing alone: live pid, symlink, regular file, other uid (injected), entry gone before `lstat`.
- `redirectTempDir`: all three variables set; a variable that was set is restored; one that was unset is deleted.
- `removeRunRoot` on POSIX: mode-0 directory, path past `PATH_MAX`, symlink to an outside file whose mode and content stay the same. These run on Ubuntu and macOS in CI, which checks the GNU `chmod` and `rm` that were not probed here.
- Sweep: one root that cannot be removed is reported with its path and reason, and the next one is still removed.

`isProcessAlive` rows move from `fixture-prune.test.ts` to `process-liveness.test.ts` unchanged.

Integration, `tooling/test/integration/vitest-temp-root.test.ts`, following `bench-warmup-throw.test.ts`. It spawns the real Vitest on a two-project fixture under `tooling/test/fixtures/temp-root/`, with `TMPDIR`, `TMP` and `TEMP` set to the test's own directory:

| Given | Then |
|---|---|
| a run with a passing and a failing test that both leave a directory | both saw the same single root; it is gone; the exit code is that of the failure |
| a run killed with `SIGKILL` while its test waits | its root remains; the next run removes it |
| a root named after a live child process, and a symlink with a matching name | the next run keeps both, and the symlink's target |

The waiting fixture test ends by itself after 20 seconds, because the kill can leave its worker alive.

Final check, by hand and quoted in the PR: list `tsgit-run-*` under the temp directory after `npm run validate`; none may belong to a dead process.

## Out of scope

- Rewriting per-test cleanup in the integration files: the root makes it unnecessary.
- `test/runtime-parity` and the tooling scripts that use `os.tmpdir()` outside Vitest: they do not load `vitest.config.ts`.
- Vitest's own transform directory (`<tmpdir>/<21 characters>`): it is chosen before `globalSetup` runs, so a killed run leaves it outside the root, and its name carries no pid.
- Deleting the leftovers already on disk: a manual step for the owner.
