# Doctrine

Rulings the user made against or beyond a design's recommendation, stated as rules the next
design can apply without reopening the conversation. Each entry cites the ruling that records it.

## D-1 — A pinned same-cut row folds its read side into the run that pinned it

- **Trigger:** a design recommends shipping a pinned backlog item from the same release-order cut separately because its locus is a shared primitive with unpinned routes, while the read-side fix is small and its rows are already pinned.
- **Rule:** fold the pinned read side into the current change with its interop rows; leave the unpinned write routes out until pinned; never park a pinned row behind "needs its own pins" when the pins exist.
- **Evidence:** R-1164
- **Counter-cases:** none

## D-2 — A faithfulness fix is folded whole even when its second half reaches past the command under change

- **Trigger:** a pinned git divergence has one half inside the command's perimeter and one half in a shared primitive every consumer uses (the loose-ref listing, for one), and folding only the inner half leaves the pinned row red; or a row the change newly makes reachable inherits a divergence the shared primitive already has on main.
- **Rule:** fold both halves in the same change, cover the shared half with its own unit rows and an interop pin per affected consumer; a half-fix that leaves the row red is not a fix.
- **Evidence:** R-1160, R-1201
- **Counter-cases:** none

## D-3 — A pinned refusal mismatch in a function the change edits is folded even when the fix breaks the API

- **Trigger:** an in-scope refusal mismatch (git refuses, tsgit returns a default) sits in a function the change already edits, and the faithful fix turns a returning public method into a throwing one.
- **Rule:** fold it in the same change with a ruling and mark the commit breaking (`!`); never park a pinned refusal mismatch in the divergence ledger because its fix breaks the API.
- **Evidence:** R-1190, R-1599, R-1620
- **Counter-cases:** none

## D-4 — Faithfulness binds git's data-destroying arms on skip and error paths

- **Trigger:** a pinned git behaviour on a skip or error path (`-k`, a refused rename) deletes or strands user data, and the design recommends a safe divergence instead.
- **Rule:** copy git's observable outcome, data loss included, and record the upstream defect in the ruling; never diverge because git's behaviour looks broken. A write outside the repository still goes to the user for security sign-off.
- **Evidence:** R-1220, R-936, R-937
- **Counter-cases:** none

## D-5 — A divergence review proves in a seam the change edits is folded whole, even when its cause predates the change

- **Trigger:** review proves a git divergence whose locus is a line or function the change already edits, but whose cause predates the change and lies outside the brief's subject; the design recommends deferring it to impact triage; or the design recommends the ledger because the divergence needs a rare state, such as a corrupt store; or the design pins one consumer per family of callers and argues that the others reach the seam through the same helper and cannot fail apart.
- **Rule:** fold it in the current change, per consumer of the seam, with a ruling and an interop pin per consumer; do not defer a proven divergence in an edited seam because it is off-subject; rarity is not a reason to leave it; a command that reaches the seam through a shared helper is still a consumer and gets its own interop row.
- **Evidence:** R-1234, R-1359, R-1419, R-1622, R-1630, R-1703
- **Counter-cases:** none

## D-6 — A faithfulness fix that only changes verdicts or returned values is not marked breaking

- **Trigger:** a faithfulness fix changes what a command returns or matches on existing repositories (a glob dialect, case folding, a returned field's value) without changing a signature or type and without turning a returning method into a throwing one, and the design asks whether the commit carries `!`; or a change adds an optional option or an optional result field and the design asks whether that type change carries `!`.
- **Rule:** ship it as a plain `fix(<scope>):`; an additive optional member (option or result field) ships as `feat(<scope>):` without `!`; keep `!` for D-3's case (a returning public method starts throwing) and for signature or type changes that break a compiled caller (a removed, renamed, narrowed or newly required member).
- **Evidence:** R-1257, R-1287
- **Counter-cases:** none

## D-7 — A perf gate on work git itself does is a bench pair against a same-process floor twin

- **Trigger:** a faithfulness fix makes a hot path do work git does and main skipped (a hash per racy entry, an `lstat` per probe, a set test per rule), and the design asks which perf gate to add or proposes a ratio it has not measured.
- **Rule:** add one bench row for the new work and a floor twin in the same process, made of the command's settled cost plus only the work no implementation can avoid; measure both on the fixture before the ratio is set; put the gate between the measured ratio and the ratio of the defect it guards; never gate against main.
- **Evidence:** R-1267, R-1255, R-1247
- **Counter-cases:** R-1410 — work done once per command run (one index lock, one index write) with no work per entry takes no bench pair; R-1416 — a pass per entry that only uses the CPU, measured below 1 ms per 100,000 entries beside passes of the same size the call already makes, takes no bench pair when the PR states the measurement; R-1482 — a defect that adds under 10% of the command's own cost sits within the run-to-run noise of the floor, so the gate pairs the ratios within each run: every run puts new/floor below defect/floor, and the smallest per-run gap is recorded.

## D-8 — A config refusal is folded for the keys tsgit reads; display-only keys go to the ledger

- **Trigger:** a git config pass the change folds also parses keys that only steer rendered text (R-249), and lesson 065 asks for the whole parse sequence.
- **Rule:** validate every key tsgit consumes in that pass, with those keys' ordering rules; record the display-only keys as one row in `docs/known-divergences.md`; never add a validator that no reader uses.
- **Evidence:** R-1288
- **Counter-cases:** none

## D-9 — A path that recreates a git operation fires git's hooks even when tsgit's standalone command does not yet

- **Trigger:** a sequencer or rebase step recreates an operation (a merge, a commit) and the design recommends firing only the hooks tsgit's own command fires, because the command's missing hooks are already a backlog item.
- **Rule:** fire every hook git fires on that path, in git's order and with git's arguments, and pin each one in interop, including a failing blocking hook (whether the step stops or aborts); the standalone command's gap stays its own item.
- **Evidence:** R-1317
- **Counter-cases:** none

## D-10 — A fix in a shared writer is pinned with the full matrix for every consumer the harness lists

- **Trigger:** a faithfulness fix sits in a seam several commands share, the interop harness already lists those consumers, and the design recommends the full matrix only for the commands the brief names, with one row or none for the others.
- **Rule:** run every row of the matrix for every consumer the harness lists; never thin the pin for a consumer because the brief did not name it.
- **Evidence:** R-1404
- **Counter-cases:** none

## D-11 — A divergence the change's own pin rows expose is folded, even in a seam the change does not edit

- **Trigger:** an interop row the change adds mismatches git for a cause outside the seam the change edits (another command's path), the mismatch is confirmed on main without the change, and the design recommends narrowing the row's comparison and recording the gap in the ledger; or the design shapes the row's fixture so the divergence does not show, and lists it as out of scope; or the change's probes meet again a divergence already recorded in `docs/known-divergences.md`; or the design proposes to match a file git writes for the common shapes and to record in the ledger the shapes that need a rare key or attribute; or the design converts a field in one returning command and lists the other commands that return the same field as out of scope, because the brief fenced them; or the probes of the change expose a defect on another command's path that the change makes visible, and the design recommends its own change although the design is not past the size of its row.
- **Rule:** fold the fix in the current change with its own git pins and a ruling; never narrow a row's comparison or shape its fixture to step around a confirmed divergence; a file git writes is matched in every shape the pins expose, and a rare key or attribute, or the size of the fix, is not a reason to leave a shape out; a field one command starts to return converted is converted in every command that returns it; bring the tally to the user when folds start spawning new edges.
- **Evidence:** R-1409, R-1413, R-1428, R-1494, R-1506, R-1592, R-1613, R-1648, R-1688
- **Counter-cases:** R-1496 — a divergence met outside the file under change, in the state a refused command leaves, whose fix has no known cost, goes to known-divergences with its proof. R-1507 — a shape that needs its own port member and codec, in a change already past the size of its row, ships as its own change (D-14). R-1521 — a ledger row met again that loses no byte, whose fix is which line each command picks, at calls in command files the change does not edit, one of them a call the next ranked item edits, stays in the ledger.

## D-12 — An invariant git holds by construction is kept by construction

- **Trigger:** git's behaviour guarantees a property through its mechanism (two temporary files never share a name, for one), and the design reproduces it with a method that only makes a violation improbable.
- **Rule:** reproduce the guarantee itself; never accept a probabilistic stand-in for a property git cannot violate.
- **Evidence:** R-1440, R-1699
- **Counter-cases:** none

## D-13 — A destructive edge git itself has is copied, not fixed

- **Trigger:** git's own behaviour is destructive or unsafe at an edge (it follows a symlink out of the work tree, or deletes more than a user may expect), and a design proposes that tsgit diverge for safety.
- **Rule:** copy git; a destructive edge git itself has is not a reason to diverge, and the PR states the edge.
- **Evidence:** R-1485, R-1596, R-1621, R-1629
- **Counter-cases:** none

## D-14 — A second mechanism the first does not need ships as its own change when the design outgrows its row

- **Trigger:** the design of a row comes out well above the row's size, and one of its parts is a second mechanism with its own port member, codec and pins; the first mechanism works without it, and leaving it out changes nothing that is right on main.
- **Rule:** split that part into its own change, ranked right after, with a ruling that names what stays wrong until it ships; the change keeps every row the first mechanism already makes right, and compares the rest only where the text converts.
- **Evidence:** R-1507, R-1527
- **Counter-cases:** R-1681 — the change a split left to later, once the owner opens it, takes the mechanism the split refused, which ends the split and does not oppose it.

## D-15 — Text read from stored bytes carries a byte no charset names as an escape, out and in

- **Trigger:** a reader returns text git stores as bytes (a commit message, a reflog subject, the name or email beside it, a ref name), a stored byte is not UTF-8 and no charset names it, and the design asks what the returned string holds for that byte, or proposes U+FFFD in the string with the bytes in a second field.
- **Rule:** return the escape, the lone surrogate that stands for the byte, where git prints the byte unchanged, and write a caller's text that holds one as that byte; never return U+FFFD with a byte field beside it. Work-tree entry names, and names built from commit text, keep their own rulings: they stay on the decoded view.
- **Evidence:** R-1502, R-1514, R-1523
- **Counter-cases:** none

## D-16 — A name or path a command returns names the same thing when it is passed back

- **Trigger:** a command returns the name or path of something on disk that another command takes back as an argument, a byte of it is not UTF-8, and the returned text could name another file or directory.
- **Rule:** the returned text names the same thing when it is passed back: it keeps the byte. Work-tree entry names, and names built from commit text, keep their own rulings.
- **Evidence:** R-1541 (tested)
- **Counter-cases:** none
