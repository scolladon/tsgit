#!/usr/bin/env bash
# Verifies the published tarball: size cap, content inventory, and types
# resolution. Run via `npm run verify:tarball` or in CI on tag push.

set -euo pipefail

QUICK=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# Compressed tarball cap. The published package ships dual ESM+CJS code plus
# dual .d.ts/.d.cts types (both structurally required — dropping either is a
# breaking change) plus the single-file browser bundle served from the CDN
# root fields. Since the per-command export split (one rollup entry per
# `src/application/commands/*.ts`, R-640), that runtime/types pair is now
# emitted across 60 entries and layer-coarse shared chunks instead of 11
# entries and 16 chunks, so the honest floor moved with it. Measured:
# published 3.3.0 packed 94 files / 736 732 B (95.9% of the old 750 KiB cap);
# the naive fine-chunked split packed 580 files / 867 276 B (112.9% of the
# old cap — the failure that forced this review); the shipped layer-coarse
# chunking packs the same surface at 787 783 B, because ~10 consolidated
# chunks stop paying a per-file gzip window 143 times. The cap is set ~14%
# above that measured 769 KiB (787 783 B) floor — the same convention that produced
# 750 KiB from a 656 KiB floor — so a change that meaningfully grows any of
# the three still fires the guard for a considered review rather than an
# automatic bump. Source maps are not shipped, so they do not count against
# this cap. Raised 880 -> 884 KiB by the perf-remediation work: the measured
# pack landed at 902 275 B, 1 155 B over the old cap, attributable to the
# disk-windowed quarantine pack walk, the gc temp-litter rules, and the
# cross-hop delta-depth accounting — all runtime code shipped in every
# distribution form, none removable without dropping the behaviour.
# Raised 884 -> 885 KiB by the reflog malformed-line parity work: the
# measured pack landed at 905 458 B, 242 B over the old cap, attributable
# to the lenient read seam, the rewrite/move store verbs and the
# byte-faithful rewrite tier — runtime code shipped in every distribution
# form, none removable without dropping the behaviour.
# Raised 1439 -> 1440 KiB by the gc size-lying loose blob work: the measured
# pack landed at 1 474 199 B, 663 B over the old cap, attributable to the gc
# build-then-install staging, the loose-truncation verify, the header-only blob
# want typing and the LOOSE_OBJECT_CORRUPT refusal — runtime code shipped in
# every distribution form, none removable without dropping the behaviour.
# Raised 885 -> 886 KiB by the tree entry-name byte-sensitivity work: the
# measured pack landed at 906 622 B, 382 B over the old cap, attributable to
# the raw name bytes every tree entry now carries, the factory that copies
# them, the shared entry-byte module and the whole-remaining-path descent
# fallback — runtime code shipped in every distribution form, none removable
# without dropping byte fidelity.
# Raised 886 -> 888 KiB by that work's review round: the measured pack landed at
# 908 613 B, 1 349 B over, attributable to git's dotgit alias fold (HFS
# ignorable code points, NTFS short names, case folding) and the path
# validation added at the archive, merge and submodule boundaries — runtime
# code shipped in every distribution form, none removable without dropping
# either parity with git fsck or a traversal refusal.
# Raised 888 -> 898 KiB by the delta-writing packer: the measured pack landed at
# 917 618 B, 8 306 B over the old cap, attributable to the delta instruction
# encoder and its typed-array base index, the selection policy, the lazy
# sliding window with its window-memory accounting, the object-metadata read
# path and the three new `pack.*` config finders — runtime code shipped in
# every distribution form. None of it is removable without dropping delta
# compression, which is the whole feature: it takes gc output from a x1.29-6.91
# inflation against git down to x1.42 on real history (gc vs gc), x1.58 and
# x5.43 on the two synthetic corpora. This is the largest single raise in the
# list because it is the largest single behaviour addition. The figure includes
# this change's own review round: the delta encoder was rewritten to flush
# literal runs incrementally (fixing a RangeError crash on ~330 KB objects),
# pack successor offsets gained a bounds refusal, and the window budget began
# charging its delta index the way git charges sizeof_delta_index() — together
# ~618 B beyond the first post-implementation measurement.
# Raised 898 -> 904 KiB by the streaming index pass: the measured tarball landed
# at 923 927 B, 4 375 B over the old cap. The receive path's single fixed-point
# resolve loop is replaced by three modules that ship in every distribution
# form — a sequential scan and a root-down forest walk, a typed-array record
# store with two sorted child indexes, and the extracted pack byte source — plus
# one byte-capped base cache. The pack-index slab widening pays some of it back
# (the hex-bearing writer entry array and its `hexToBytes` round-trip are gone),
# but not all: the net is a smaller raise than the delta packer's while carrying
# more new code, because deleted code offsets it. None is removable without
# giving up the bounded-memory indexer, which is the whole feature: it takes a
# real clone of this repository's own history from 799.5 MB of peak residency
# down to 207.4 MB, measured locally.
# Raised 904 -> 906 KiB by the adapter occupant-refusal work: the measured tarball
# landed at 926 548 B after the five implementation parts (852 B over the old cap) and at
# 927 329 B after three review cycles. Attribution measured on a clean build, not
# assumed: reverting only the port JSDoc this work added inside the two emitted type
# chunks and repacking recovers about 1.3 KB (1 336 B on this tree) — every `.d.ts` AND
# `.d.cts` carries that prose verbatim 3.7 MB apart, beyond gzip's window, and two
# independent measurements agreed on the total while disagreeing on any per-member
# split, so no split is recorded. The adapter guards (a shared occupancy predicate, a
# leaf guard on non-exclusive write, a rename precondition with its dispatch split, the
# two-phase ancestor walk with its recorded-chain short-circuit, a stale-handle write
# guard, the browser's rejection classifiers and self-rename guard) are the remainder.
# The prose is removable without behaviour loss but not without dropping the port
# contract from consumers' editors, which is why it stays; the guards close paths where
# the adapter silently overwrote or merged what the node adapter and canonical git refuse.
# Raised 906 -> 908 KiB by the Windows rename-kind emulation: the measured tarball landed
# at 928 803 B, 1 059 B over the old cap. Attribution: the rename precondition's explicit
# pre-rename kind check and its two lstat probes, the fourth PathPolicy capability flag
# (paid in every hand-built policy literal, including the browser bundle's dependency-free
# stand-in), and the port JSDoc extension to `rename`/`atomicRename` — which every `.d.ts`
# AND `.d.cts` carries verbatim, costing about 1.3 KB per edit here, as the prior raise's
# measurement established. None of it is removable without dropping POSIX rename-kind
# parity on a platform whose own rename does not enforce it.
# Raised 908 -> 909 KiB by the review round of the Windows rename-kind emulation: the
# measured tarball landed at 930 255 B, 463 B over the old cap. Attribution: the
# entry-identity test (device and inode) that replaced the string self-rename escape, the
# canonical-source containment re-check, the two-step replacement's own method with its
# ENOENT fall-through and best-effort restoration of an emptied destination, and the port
# JSDoc corrections to `rename`/`atomicRename` — carried verbatim by every `.d.ts` AND
# `.d.cts`. Each closes a data-loss route the review measured on Windows; none is removable
# without reopening one.
# Raised 909 -> 910 KiB by the second and third review cycles of the rename-kind emulation:
# the measured tarball landed at 931 069 B, 253 B over the old cap. Attribution: the
# byte-identical self-rename short-circuit, the bigint entry-identity compare with its
# canonical-path fallback and the absence-tolerant realpath it needs, and the restoration
# that runs only for a directory the arm itself removed — each closes a self-rename or
# residue route the second cycle measured; none is removable without reopening one.
# Raised 910 -> 918 KiB by the name-hash delta-ordering work: the measured tarball landed
# at 935 975 B, 4 135 B over the old cap. Attribution: the pack name-hash module and its
# `PathHasher` seam, the widened emission comparator carrying the name-hash and recency
# terms, `buildPack`'s identified-object input with its mixed-recency refusal, `walkTree`'s
# per-frame hash fold and byte-path option, and the three window mechanics git's packer
# carries (the depth-scaled search bound, best-base promotion with max-depth non-admission,
# and the fifty-byte delta floor) — all runtime code shipped in every distribution form,
# none removable without dropping the behaviour this entry exists to add.
# Raised by 8 KiB rather than the minimum 5 because the review round is still open: the
# rename-kind work took four separate raises (906 -> 908 -> 909 -> 910) as each review cycle
# overran the previous cap by a few hundred bytes, and each raise cost a full validate re-run.
# Re-measure once at the end of review rather than bumping again per fix commit.
# The closure and history-walk work then added the object-closure prune, the shared
# commit-graph reader and the not-side marker; its end-of-review measure overran 920 KiB
# by 65 bytes, so the cap is 921 KiB.
# Raised 921 -> 924 KiB by the loose-object cache type flip: the measured tarball landed
# at 945 249 B, 2 145 B over the old cap. Attribution: the new `ObjectContent` type and
# `parseObjectContent` function (public, re-exported from the domain barrel and — as
# `RawObject` — from the primitives barrel, each carrying its own JSDoc in both `.d.ts`
# AND `.d.cts`), plus the runtime additions every distribution form ships: the exported
# `verifyObjectContent` incremental-hash helper that replaces a header-copy-then-hash
# with hash-and-compare, and the cache-entry-overhead constant its sizer charges. None is
# removable without reintroducing the per-read header buffer this change exists to drop.
# Raised 924 -> 927 KiB by the ref, HEAD, config-epoch and reflog work in the same
# change set: the measured tarball landed at 948 653 B, 2 477 B over the old cap.
# Attribution, all runtime code every distribution form ships: the repo-settings
# validation tier and its session-memoised verdict, the single HEAD reader with its
# lstat-identity slot, the config epoch's trusted-entry bookkeeping, the packed-refs
# snapshot path and the pooled loose-ref enumeration, and git's reflog expire model
# (per-ref mark walk with a date-bounded frontier). None is removable without dropping
# the behaviour each one exists to provide.
# Raised 927 -> 928 KiB by the review round's own fix commits: the measured tarball
# landed at 949 335 B, 87 B over. Attribution, all runtime code every distribution form
# ships: git's leftover-frontier re-walk and gentle peel in the reflog expire model, the
# repo-settings verdict re-keying, the synchronous pack-registry peek, and the bounded
# start-point tag walk. None is removable without dropping the behaviour each provides.
# Raised 965 -> 968 KiB by the git-faithfulness fix batch: the measured tarball landed
# at 990 976 B, 2 816 B over the old cap. Attribution, all runtime code every
# distribution form ships: git's `parse_refspec` grammar for both the fetch and the
# push key, `branch_checked_out`'s rebase and bisect claims over every worktree's own
# state files, the fatal-msg-id demote refusal with its own error member, the loose-ref
# and object-id refusal escaping and its caps, the reftable restart-offset and symbolic-target
# bounds, and the shared `~/` pathname expansion. None is removable without dropping
# the refusal or the parity each one exists to provide.
# Raised 968 -> 969 KiB by the `[fsck]` configuration and ref-walk fix batch: the
# measured tarball landed at 991 421 B, 189 B over the old cap. Attribution, all
# runtime code every distribution form ships: the accumulating `fsck.skipList` read
# and the unioning loader it feeds, the valueless-key refusal ahead of the msg-id
# grade, the ref-integrity walk's read-through-a-link mark and the content grade it
# gates. None is removable without dropping the refusal or the parity each one
# exists to provide.
# Raised 969 -> 970 KiB by the doc-attachment repair and the packed-refs ordering
# fix: the measured tarball landed at 993 180 B, 924 B over the old cap. Two
# sources, both shipped. First, sixteen doc comments that sat above another doc
# comment instead of above a declaration reached no declaration at all, so the
# published `.d.ts` files carried no summary for `openRepository`, `mergeBase`,
# `CatFileBatchEntry`, `loadReftableStack`, `commitHeader` and `cacheDeltaBase`;
# reattaching them is what a type-declaration bundle is for and costs about
# 1.1 KiB. Second, `packedRefsWithout`'s forward merge and the record-index
# bisection that replaced the by-name map are runtime code every distribution
# form ships. Neither is removable without dropping the published documentation
# or the ordering parity it exists to provide.
# Raised 970 -> 987 KiB across the Node I/O strategy and cold read pipeline's
# implementation and review rounds: the measured tarball lands at 1 010 313 B,
# 375 B under the cap after the prologue/hex-encoder refactoring pass. The
# growth is runtime code every distribution form ships: the synchronous fast
# path and its per-turn budget, the non-throwing lstat/readUtf8 probes on
# every adapter, the batched open-time layout probes, the pack window cache,
# the browser directory-handle cache, the pack re-scan on a full-object miss,
# and the declared-size refusals on index-pack and on buffered and streamed
# reads. None of it is removable without dropping the behaviour
# each one exists to provide.
# Raised 987 -> 991 KiB by the rename-detection git-parity work: the measured
# tarball lands at 1 014 074 B, 3 386 B over the old cap, attributable to the
# header-claim size read and size-gated fingerprint-and-drop hydration, the
# copy-aware exact pairing and use-count rename/copy labelling, the single
# two-pass candidate matrix, the -B write-back and type-change breaking —
# runtime code every distribution form ships, none removable without dropping
# git's rename, copy and break behaviour.
# Raised 991 -> 993 KiB by that work's later parts: the measured tarball lands
# at 1 016 049 B, 1 265 B over, attributable to -B without rename detection,
# the complete-rewrite numstat of a kept-broken modify and the same-basename
# pre-pass — runtime code every distribution form ships.
# Raised 993 -> 994 KiB by the review-round perf and correctness fixes to
# that work: the measured tarball lands at 1 017 690 B, 858 B over the old
# cap, attributable to the basename pre-pass's own declared-size gate ahead
# of any blob read, the shared per-source/per-destination basename
# precompute the inexact matrix now reuses, seeding the matrix's fingerprints
# from bytes the -B break-attempt pass already read, and the size-only
# loose-object read's header-length refusal (matching git's fixed-size
# header buffer) — runtime code every distribution form ships, none
# removable without giving back the reads or the refusal each one exists to
# avoid or add.
# Raised 994 -> 995 KiB by that work's code-review refactor: the measured
# tarball lands at 1 018 609 B, 753 B over, attributable to naming the rename
# pipeline's steps, replacing boolean flags with named unions and making the
# selection passes return their state instead of mutating it — readability
# the review required, shipped in every distribution form.
# Raised 995 -> 997 KiB by the Compressor port's capped inflate and truncating
# head inflate: the measured tarball lands at 1 020 546 B, 1 666 B over the
# old cap, attributable to inflate's new optional output-cap parameter and
# its cap-exceeded error mapping across all three adapters, the new
# inflateHead port member and its node growing-prefix probe, and
# GrowableBuffer's overflow-policy write path (refuse vs. truncate) —
# runtime code every distribution form ships, none removable without
# dropping the bounded, non-throwing header read the capped inflate exists
# to provide.
# Raised 997 -> 998 KiB by the loose object resolver's buffered read tier:
# the measured tarball lands at 1 021 208 B, 280 B over the old cap,
# attributable to the header-probe-then-bounded-inflate read path, its
# overrun refusal, and threading the buffered/streamed read mode through
# the resolver, `show` and `read-object` — runtime code shipped in every
# distribution form, none removable without dropping the bounded read that
# refusal exists to enforce.
# Raised 998 -> 999 KiB by the diff -w whitespace-drop predicate's own
# buffered loose read: the measured tarball lands at 1 022 143 B, 191 B over
# the old cap, attributable to blob-source.ts's `looseMode` option, its
# buffered bytes- and stream-arm routing through `inflateLooseBuffered` and
# `applyLooseVerdict`, and the incremental claim bound the stream arm now
# checks — runtime code shipped in every distribution form, none removable
# without giving back the buffered read the whitespace-drop predicate takes.
# Raised 999 -> 1000 KiB by fsck reporting a size-lying loose object like
# git: the measured tarball lands at 1 023 238 B, 262 B over the old cap,
# attributable to content-validation.ts's buffered-tier verdict routing
# (truncate/underrun/refuse) and the zero-pad hasher an under-run claim
# streams through — runtime code shipped in every distribution form, none
# removable without dropping the hash-mismatch/corrupt-object parity fsck
# now reports for a size-lying blob.
# Raised 1000 -> 1004 KiB by xdl_change_compact and its indent heuristic
# (git's own default): the measured tarball lands at 1 027 076 B, 3 076 B
# over the old cap, attributable to xdl-compact.ts's group-slide/measure-split/
# score machinery — runtime code shipped in every distribution form, none
# removable without giving back git-faithful hunk placement.
# Raised 1004 -> 1007 KiB by the xdiff divide-and-conquer split engine that
# replaces the bounded Myers trace (git's own snake heuristic and cost cap):
# the measured tarball lands at 1 030 070 B, 1 974 B over the old cap,
# attributable to xdl-split.ts — runtime code shipped in every distribution
# form, none removable without giving back the whole-file-bail-free engine.
# Raised 1007 -> 1009 KiB by xdl_cleanup_records (trim ends and discard
# multi-match/no-match lines before the search runs): the measured tarball
# lands at 1 031 605 B, 437 B over the old cap, attributable to
# xdl-prepare.ts and the kept-space indirection it adds to xdl-split.ts —
# runtime code shipped in every distribution form, none removable without
# giving back the record cleanup git's own counts depend on.
# Raised 1009 -> 1010 KiB by honouring the diff attribute when scoring
# rename/break similarity like git: the measured tarball lands at
# 1 033 936 B, 720 B over the old cap, attributable to the per-path
# content-kind resolver, the diff.<driver>.binary config field, and the
# override threading through the fingerprint and break-score primitives —
# runtime code shipped in every distribution form, none removable without
# giving back the attribute-aware text/binary decision git's own scorer
# makes.
# Raised 1010 -> 1011 KiB by resolving the diff attribute PER PATH when a
# blob sits at more than one: the measured tarball lands at 1 034 979 B,
# 739 B over the old cap, attributable to the (id, content-kind) fingerprint
# cache key and the per-path override resolution it replaces — runtime code
# shipped in every distribution form, none removable without giving back
# git's own per-filespec `diff_filespec_is_binary` model.
# Raised 1011 -> 1012 KiB by the review-round bare-repo, CRLF break-score,
# and diff.<driver>.binary batch: the measured tarball lands at
# 1 035 475 B, 211 B over the old cap, attributable to skipping the
# work-tree/HEAD `.gitattributes` source in a bare repository (the one
# shared attribute provider every rename/break/patch/numstat caller reads
# through), the CR-excluded `literalAdded` break-score fix plus its
# `should_break` sanity clamp, and treating `diff.<driver>.binary` as
# git's own `auto`/bool tristate instead of a plain boolean — runtime code
# shipped in every distribution form, none removable without giving back
# the bare-repo attribute lookup, the CR-faithful break score, or the
# tristate config parity.
# Raised 1012 -> 1013 KiB by fsck's non-blob under-run fix: the measured
# tarball lands at 1 036 308 B, 20 B over the old cap, attributable to
# content-validation.ts's `nonBlobRefuseResult` routing — runtime code
# shipped in every distribution form, none removable without dropping the
# zero-padded hash-path-mismatch parity fsck now reports for a size-lying
# commit, tree or tag, matching what it already reported for a blob.
# Raised 1013 -> 1014 KiB by the textconv numstat fix: the measured tarball
# lands at 1 037 558 B, 246 B over the old cap, attributable to
# `numstatOldContent`/`numstatNewContent` on `PatchFile` and the raw-bytes
# threading through materialise-patch-files.ts's five branches — runtime code
# shipped in every distribution form, none removable without giving back
# git's own builtin_diffstat parity (numstat/stat count the RAW blob, never
# the textconv OUTPUT the patch hunk renders).
# Raised 1014 -> 1367 KiB by the alternates object lookup and the git-faithfulness
# work that shipped with it: the measured tarball lands at 1 397 649 B, 359 313 B
# over the old cap (main packs 1 038 052 B on the same toolchain, so the branch
# adds 359 597 B, +34.6%), measured on a clean build after a dedicated trim pass.
# Attribution, by layer, all runtime code every distribution form ships plus the
# matching `.d.ts`/`.d.cts` surface: the alternates chain in the object store and
# fsck/gc's alternates handling; git's merge rename and directory-rename
# detection and the merge command line; histogram, patience and match-trees
# diff; ERE message search on a linear automaton with a bounded back-reference
# matcher; the export-subst pretty expander (user format, trailers, dates,
# re-encoding, wrapping, width tables); the rev-parse grammar and
# ambiguous-name candidates; the push/fetch/pull rework with its ref map and
# branch tracking; rebase-merges, octopus and autostash; and commit-graph split
# chains, Bloom filters and their verification. The browser bundle carries the
# same code (692 668 -> 997 046 B raw). This is the largest single raise in the
# list because it folds a whole release's worth of git surface into one change
# set; none is removable without dropping the parity each piece exists to add.
# The per-call-overhead perf fixes that followed (ref-miss and root-ref probes,
# peeled-tree type read, unordered status scan, fsck offset sort) add 652 B more
# (1 398 301 B, past 1365 KiB), hence 1366. The git-faithfulness fixes found
# while validating (gpg and ssh verifier output parsing, replace-ref names,
# fsck roots / unreadable worktree HEAD / per-copy referents, branch-tracking
# valueless merges, rebase keep-empty and label reflogs, raw --no-commit merge
# message, squash ident reads, GBK euro sign) add 999 B more (1 399 300 B,
# past 1366 KiB), hence 1367. The second ref-lookup perf round (a loose miss
# tells absence from a file in its path only when packed-refs holds the name,
# one read of a branch or start point per command, one unlink per branch-state
# file, the rev-list typing walk's shallow set read once) adds 1 678 B more
# (1 400 978 B, past 1368 KiB), hence 1369. The racily-clean smudge on index writes
# (git's `do_write_index`, R-949) adds 969 B more (1 402 019 B, past 1369 KiB),
# hence 1370.
# Per-row size-limit attribution: docs/design/bundle-size-optimization.md.
# Raised 1370 -> 1410 KiB by the EOL conversion subsystem: the measured pack
# landed at 1 421 159 B, 18 279 B over the old cap, attributable to the
# conversion domain (text statistics, the CRLF action and converters, the
# ident scanners and stream transforms), the per-path conversion resolver and
# composer, the direction-taking attribute providers and the working-tree
# writer every checkout, merge and archive route now writes through — runtime
# code shipped in every distribution form, none removable without dropping
# the behaviour. The 40 KiB step leaves review-round headroom in place of the
# per-cycle re-raise a previous three-cycle review paid for.
# Raised 1410 -> 1423 KiB by byte-exact index paths: the measured pack landed
# at 1 448 579 B, 4 739 B over the old cap, attributable to the raw-path codec
# and keys, the escaped merge engine, the symlink-safe write wave and the git
# merge/checkout gaps folded with them (file/directory conflicts, emptied
# directory pruning, the staged-only cherry-pick check). Measured rounded up to
# the next KiB plus 8 KiB of review headroom.
# Raised 1423 -> 1424 KiB by the add directory/file and conflict-stage work:
# the measured pack landed at 1 457 786 B, 634 B over the old cap, attributable
# to the directory/file replacement rule, the resolve-undo encoder and merge,
# and the unmerged-path pathspec predicates. Measured rounded up to the next KiB.
# Raised 1424 -> 1425 KiB by the .gitmodules/.git alias scan and the Windows
# backslash refusal: the measured pack landed at 1 458 653 B, 477 B over the old
# cap, attributable to the whole-path NTFS scan, the windows index path rules and
# their threading through every index-write surface. Measured rounded up to the next KiB.
# Raised 1425 -> 1436 KiB by the cache-tree and write-path work: the measured
# pack landed at 1 469 515 B, attributable to the cache-tree planner and
# driver, the two-way checkout carry, the conflict-stop stats and the
# FileSystem write options type in both ESM and CJS declarations.
# Raised 1436 -> 1439 KiB by the review fixes of that work: the measured pack
# landed at 1 472 330 B, attributable to the cache-tree repair abort, the
# pruned HEAD/target walk of a branch switch and the bounded literal read.
# Raised 1440 -> 1442 KiB by the pathspec glob-dialect work: the measured pack
# landed at 1 476 231 B, 1 671 B over the old cap, attributable to the dialect
# matcher, its fast paths, the refusal helpers, the index-side pass and
# `subpathOffset`, offset by the removed `scanStar`, `containsGlob`,
# `compileLiteral`/`compileDirectory` and `enforceLiteralMustMatch` — runtime
# code shipped in every distribution form, none removable without dropping the
# behaviour.
# Raised 1442 -> 1444 KiB by the review and refactoring rounds of the pathspec
# glob-dialect work: the measured pack landed at 1 477 954 B, 1 346 B over the
# old cap, attributable to the one-pass pathspec verdict, the literal-suffix
# post-filter, the ping-pong matcher rows, the shared positive tracker, the
# ancestor-aware literal escape and the hidden conflicted-path staging pass —
# runtime code shipped in every distribution form, none removable without
# dropping the behaviour.
# Raised 1444 -> 1447 KiB by the folded add, checkout and rm fixes of the same
# work: the measured pack landed at 1 481 458 B, 2 802 B over the old cap,
# attributable to the skip-worktree filters and the sparse split, the checkout
# universe filter, the ignored collector with its `force` wiring,
# `firstIgnoredOf`, the gitlink step with `gitlinkHeadOf`, and the host-gated
# validators — runtime code shipped in every distribution form, none removable
# without dropping the behaviour.
# Raised 1447 -> 1450 KiB by the review round of the folded add, checkout and rm
# fixes: the measured pack landed at 1 484 245 B, 2 517 B over the old cap,
# attributable to the gitlink probe's symlink, common-dir, objects/refs and
# unresolvable-HEAD rules, the repository-format scan shared with the gitlink
# reader, and the tree-source skip-worktree restore — runtime code shipped in
# every distribution form, none removable without dropping the behaviour.
# Raised 1450 -> 1454 KiB by the embedded-repository staging work: the measured
# pack landed at 1 488 266 B, 3 466 B over the old cap, attributable to the
# nested-repository walk hook and leaf, the probe split, the embedded-repository
# reader, the error member with its message, the embedded step and the
# index-side type change, and the literal ancestor probe — runtime code shipped
# in every distribution form, none removable without dropping the behaviour.
# Raised 1454 -> 1455 KiB by the embedded-repository review fixes: the measured
# pack landed at 1 489 535 B, 639 B over the old cap and 1 269 B over the
# pack before them, attributable to the oversized-gitfile error member with its
# message, the oversized kind and regular-file gate of the gitlink probe, the
# beneath-an-entry lookup, the bounded reads of a nested HEAD and commondir,
# and the ignored-inside-repository filter — runtime code shipped in every
# distribution form, none removable without dropping the behaviour.
# Raised 1455 -> 1473 KiB by the status gitlink parity work: the measured pack
# landed at 1 507 470 B, 17 550 B over the old cap, attributable to the gitlink
# HEAD comparison and dirty check in the comparison primitive, the submodule
# ignore-mode resolution, the rm absorption (relocation through the real path,
# the nested-gitlink validation, the unreadable-checkout arm), the sequencer's
# carried-gitlink rules and git's two-way keep on the clean merge arm, the
# rescheduled-pick state files and the leading-path scanner — runtime code
# shipped in every distribution form, none removable without dropping the
# behaviour.
# Raised 1473 -> 1486 KiB by the forced-checkout occupant work: the measured pack
# landed at 1 521 058 B, 12 706 B over the old cap, attributable to the occupant
# classifier shared by the checkout and merge pre-flights, the displacement pass
# before the write wave, the per-caller reset modes of the aborts and rebase start,
# the merge snapshot and rewind, the stash work-tree path set and the rebase
# reschedule state writers — runtime code shipped in every distribution form, none
# removable without dropping the behaviour.
# Raised 1486 -> 1488 KiB by the forced-checkout same-commit work: the measured pack
# landed at 1 523 012 B, 1 348 B over the old cap, attributable to the stale-entry
# pass and its shared index-stat judge, the stash push opening refresh and reset ref
# tail, the bare-HEAD stay and the path-restore unmerged refusal — runtime code
# shipped in every distribution form, none removable without dropping the behaviour.
# Raised 1488 -> 1496 KiB by the stash apply and push faithfulness work: the measured
# pack landed at 1 530 964 B, 7 252 B over the old cap, attributable to the index-side
# judge (git's apply --cached rule: hunk application, the per-path rules, the diff
# attribute reader), the reset-to-HEAD refusal, the untracked restore verdicts, the
# walker's empty-directory report and prune entry, and the two new error codes —
# runtime code shipped in every distribution form, none removable without dropping
# the refusals git performs.
# Raised 1496 -> 1501 KiB by the git 2.56 follow-up: the measured pack landed at
# 1 536 403 B, 4 499 B over the old cap, attributable to the fsck bit-1 collapse and
# its gating, the midx owner-unavailable recovery (tri-state lookup, second-read
# fallback, header-only typing), the gitfile and bisect-hold refusals, the lazy gc
# keys, the merge-base paint queue, the per-entry CRC base attribution and the
# own-pack REF_DELTA base lookup — runtime code shipped in every distribution form,
# none removable without dropping the refusals and recoveries git performs.
# Raised 1501 -> 1510 KiB by the fsck broken-ref-chain and unreadable-ref work: the measured
# pack landed at 1 546 052 B, 9 028 B over the old cap, attributable to git's loose-body
# grammar (symref whitespace, direct-oid trailers, both widths), the referent and root-ref
# predicates, the userland realpath referent with its per-platform hop limit, the no-follow
# integrity walk with its stat, open and iterate refusals, the per-worktree listing, the
# discovery and explicit-route searchability checks and the new fsck finding arms —
# runtime code shipped in every distribution form, none removable without dropping the
# findings and refusals git performs.
# Raised 1510 -> 1516 KiB by the corrupt commit-ish refusals and the unreadable fanout scan:
# the measured pack landed at 1 548 704 B, 2 464 B over the old cap, attributable to the three
# git-named refusal codes, the unswept commit-ish ladder and its named-object read, the
# sequencer's second read, the quiet read mode, the describe, blame and merge refusal arms
# with merge's parent re-read, the fanout-fault classifier with its session memo and rescan,
# and the peel fold — runtime code shipped in every distribution form, none removable without
# dropping the refusals and diagnostics git performs. Tightened 1516 -> 1514 KiB to the final
# measurement (1 549 164 B, 1512.9 KiB) plus 1 KiB once the review and the mutation triage converged.
# Raised 1514 -> 1516 KiB by the worktree ref-store walk: the measured pack
# landed at 1 551 577 B, 1 241 B over the old cap, attributable to the per-store
# integrity walk with its OS-ordered admin enumeration and store prefixes, the
# read and write ref locators behind the main-worktree namespace, the lock-name
# and bad-name predicates, the badRefName and badHeadTarget facts with their
# grades and shadow, and the unreadable-root-refs arm — runtime code shipped in
# every distribution form, none removable without dropping the behaviour.
# Raised 1516 -> 1518 KiB by the write side of the worktree ref namespace: the
# measured pack landed at 1 553 893 B, 1 509 B over the old cap, attributable to
# the parseWorktreeRef parser and the one refLocation locator every ref and
# reflog route now shares, the refname_is_safe gate on deletes and symbolic
# writes, the shared-lock refusal with its coupled-HEAD rule, and the reftable
# stack selection with its bare-name log gate — runtime code in every
# distribution form, none removable without dropping the behaviour.
# Raised 1518 -> 1519 KiB by the admin-path lock refusals (a regular file at or
# above <common>/worktrees/<id>) and the memory adapter's trailing-slash lookup
# refusal: the measured pack landed at 1 554 512 B, 80 B over the old cap.
# Raised 1519 -> 1520 KiB by grep's blob target and its line-wise binary verdict:
# the measured pack landed at 1 555 460 B, 4 B over the old cap, attributable to
# the tree-or-blob peel and the path-free blob scan — runtime code in every
# distribution form, none removable without dropping the behaviour.
# Raised 1520 -> 1522 KiB by grep's diff-attribute binary verdict: the measured
# pack landed at 1 558 419 B, 1 939 B over the old cap, attributable to the
# userdiff driver verdict with its builtin driver names, the per-target attribute
# reader, the commit-tree kind and the path a blob rev names — runtime code in
# every distribution form, none removable without dropping the behaviour.
# Raised 1522 -> 1524 KiB by the sparse keys in config.worktree: the measured
# pack landed at 1 560 058 B, 1 530 B over the old cap, attributable to the
# layered sparse reader, the worktree-config enabler, the casing-preserving
# scoped writer and the worktree sparse-boolean refusal — runtime code in every
# distribution form, none removable without dropping the behaviour.
# Raised 1524 -> 1525 KiB by the same change's review fixes: the measured pack
# landed at 1 560 653 B, 77 B over, attributable to the core.bare relocation,
# git's forward trailing-space scan and the line-based non-cone listing.
# Raised 1525 -> 1526 KiB by checkout on an unborn HEAD and the two-way carry's
# file/directory swap: the measured pack landed at 1 561 736 B, 136 B over the
# old cap, attributable to the core.ignoreCase-gated obstruction removal, the
# staged-directory deletions and the symbolic-only unborn branch switch —
# runtime code in every distribution form, none removable without dropping the
# behaviour.
# Raised 1526 -> 1528 KiB by the same change's review folds: the measured pack
# landed at 1 563 939 B, 1 315 B over, attributable to git's directory-side-wins
# rule for a sparse file/directory collision with its gateless replacement, and
# the branch-name rule shared by every branch-creation path.
# Raised 1528 -> 1529 KiB by a gitlink's path keeping its occupant: the measured
# pack landed at 1 564 986 B, 314 B over the old cap, attributable to the
# forwarded rmdir, the kept-occupant warning, the mode-aware occupant judge for
# an added or conflicted gitlink, the shared gitlink conflict writer and the
# case-blind stash prune — runtime code in every distribution form, none
# removable without dropping the behaviour.
# Raised 1529 -> 1532 KiB by sparse-aware sequencer and stash writes: the measured
# pack landed at 1 568 205 B, 2 509 B over the old cap, attributable to the
# case-folding sparse matcher (cone and non-cone), the dirty out-of-pattern file
# kept with git's warning, stash's skipped-change checkout, and the shared
# conflict-path sparse verdict and mover retirement used by the sequencer,
# stash and merge — runtime code in every distribution form, none removable
# without dropping the behaviour.
# Raised 1532 -> 1534 KiB by the same change's review folds: the measured pack
# landed at 1 569 995 B, 1 227 B over, attributable to the out-of-pattern
# up-to-date judge matching git's verify_uptodate (mode, type, core.filemode,
# core.symlinks, a symlinked or unreachable leading path, a non-file occupant),
# the leading-symlink guard on conflict-stop retirement, gitlink retirement, and
# stash's skip-worktree carry through apply --index.
# Raised 1534 -> 1538 KiB by mv's directory moves: the measured pack landed at
# 1 574 250 B, 3 434 B over the old cap, attributable to the one-step directory
# rename capability and its read-first entry-by-entry fallback, skipErrors
# reproducing git mv -k (skipped renames, abandoned-source and partial-move
# cleanup), the destination-beyond-a-symbolic-link refusal, the index replacement
# rule for a path and the paths beneath it, case-only renames under
# core.ignorecase, and the bad-source and empty-source-directory refusals —
# runtime code in every distribution form, none removable without dropping the
# behaviour.
# Raised 1538 -> 1542 KiB by git's core.fileMode, assume-unchanged and stat-field
# rules: the measured pack landed at 1 578 748 B, 3 836 B over the old cap,
# attributable to the layered core.fileMode / core.trustctime / core.checkstat
# readers and their eager and worktree-file gates, git's ce_mode_from_stat donor
# rule through add, status, stash and the stat-clean judges, the trusted exec-bit
# refusal on switch and merge, the directory-at-a-tracked-path split between the
# removed and overwrite verdicts, and the assume-unchanged trust with its
# whole-second stat-drift refusal — runtime code in every distribution form, none
# removable without dropping the behaviour.
# Raised 1542 -> 1551 KiB by git's present-file clear of the skip-worktree bit:
# the measured pack landed at 1 587 793 B, 8 785 B over the old cap, attributable
# to the missing-directory presence probe, its budgeted synchronous file-system
# member and walk, the clearing index resolver above the snapshot cache, the
# sparse.expectFilesOutsideOfPatterns reader and gate, git's per-route
# out-of-pattern predicates through add, checkout -b, stash and reset --mixed, the
# level-by-level non-cone matcher with its directory memo and git's entry-kind
# rule for gitlinks and directories over tracked files, and the glob
# literal-prefix reject —
# runtime code in every distribution form, none removable without dropping the
# behaviour.
# Raised 1551 -> 1553 KiB by git's wildmatch grammar in ignore, attribute and
# sparse patterns: the measured pack landed at 1 589 340 B, 1 116 B over the old
# cap, attributable to the case-fold rules of the shared wildmatch core (plain
# bytes lowered, ranges retried in upper case, the upper class admitting lower
# case), the set table pool and its key, the one-byte set shortcut, git's
# suffix fast path, the fixed-tail refusal, the two-entry fold and encode
# caches, the negative attribute pattern rule and the core.ignorecase reads of
# the ignore and attribute sources — runtime code in every distribution form,
# none removable without dropping the behaviour. The glob compiler's own table
# fill and tokenizer, which the shared core replaces, paid part of it back.
# Raised 1553 -> 1554 KiB by whole-second stat matching: the measured pack landed
# at 1 590 888 B, 616 B over the old cap, attributable to the stat-check policy
# carried beside the executable-bit policy through every stat judge and scan,
# git's racily-smudged test with its empty-blob lookup under both hash
# algorithms, mv's refresh of each moved entry and its comparison scope, the
# verified sets that add, mv and the tracked scan hand to the index write, and
# the stat-data keys and bounded fan-out of the racy smudge — runtime code in
# every distribution form, none removable without dropping the behaviour. The
# nanosecond comparators the whole-second compare replaces paid part of it back.
# Raised 1554 -> 1555 KiB by the leading-directory ignore rule: the measured pack
# landed at 1 591 687 B, 391 B over the old cap, attributable to the ignore session
# with its one outcome per directory chain, and to isIgnored parsing each query as
# git check-ignore parses an argument (the standard excludes read first, the
# normalized path, the empty, outside-repository and beyond-a-symbolic-link
# refusals, the root-path rule of the matcher) — runtime code in every
# distribution form, none removable without dropping the behaviour. The
# evaluator's own rule cache and both ancestor walks it replaces paid part of it back.
# Raised 1555 -> 1557 KiB by the remote-branch guess of checkout: the measured pack
# landed at 1 594 156 B, 1 836 B over the old cap, attributable to the guess module
# (the remote walk in config order, the default remote, the wildcard gate, the
# file-or-branch and ambiguous refusals), the checkout.guess line-order gate, the
# path fall-through of a switch argument and the reported created branch —
# runtime code in every distribution form, none removable without dropping the
# behaviour.
# Raised 1557 -> 1559 KiB by the same change's review folds: the measured pack
# landed at 1 595 490 B, 1 122 B over the old cap, attributable to the remote
# reader's valueless and bad-boolean refusals, the eager path probe of a switch
# argument, the work-tree gate ahead of checkout's config pass, the empty-pathspec
# refusal and add's index lock taken before its pathspec — runtime code in every
# distribution form, none removable without dropping the behaviour.
# Raised 1559 -> 1568 KiB by the lazy diff-config read and status rename pairing:
# the measured pack landed at 1 604 636 B, 8 220 B over the old cap, attributable
# to the per-class diff-config gate and its finders (driver keys, diff.renames,
# rename limits, diff.algorithm, diff.ignoreSubmodules), the status rename and
# copy pairing with its config reader, the intent-to-add work-tree pairing, the
# ChangedPath origin member and their wiring into every diff-reading command —
# runtime code in every distribution form, none removable without dropping the
# behaviour.
# Raised 1568 -> 1570 KiB by the same change's review folds: the measured pack
# landed at 1 606 950 B, 1 318 B over the old cap, attributable to the
# active-submodule predicate (submodule.<name>.active, submodule.active patterns
# with git's prefix_path and work-tree absolute mapping, url), the empty-stop
# status-class check, checkout's diff.ignoreSubmodules finder and the stash
# intent-to-add refusal — runtime code in every distribution form, none
# removable without dropping the behaviour.
# Raised 1570 -> 1573 KiB by the interactive empty-pick stop: the measured
# pack landed at 1 609 783 B, 2 103 B over the old cap, attributable to the
# empty result kind and its stop writers (pick and meld), the resumed
# drop_redundant_commits policy, the per-line REBASE_HEAD cleanup, the
# rebase-directory pending marker and commit's picked-author and reflog
# whence, and the am-in-progress refusal — runtime code in every distribution
# form, none removable without dropping the behaviour.
# Raised 1574 -> 1576 KiB by push's source refusal: the measured pack landed
# at 1 612 958 B, 1 182 B over the old cap, attributable to the source pass
# run before connecting (one-level candidate filter, ambiguous and missing
# sources), the pre-push run and send gates when nothing moves, and the
# empty-peer refusal — runtime code in every distribution form, none
# removable without dropping the behaviour.
# Raised 1576 -> 1578 KiB by the sequencer's commit hooks: the measured pack
# landed at 1 615 495 B, 1 671 B over the old cap, attributable to the
# prepare-commit-msg lookup and COMMIT_EDITMSG round-trip on every pick, merge
# -C and meld, commit.cleanup, the refused-pick stop and the post-commit run —
# runtime code in every distribution form, none removable without dropping the
# behaviour. Raised again to 1579 KiB (1 616 189 B measured) by the head-tree index view
# a recreated two-parent merge -C builds and the refused-pick translation.
# Raised 1579 -> 1582 KiB by the rebase todo parser: the measured pack landed at
# 1 619 051 B, 2 155 B over the old cap, attributable to the per-line todo fault
# pass, the not-started state writer and its resume, and the start post-checkout —
# runtime code in every distribution form, none removable without dropping the behaviour.
# Raised 1582 -> 1585 KiB by the todo review round: the measured pack landed at
# 1 622 688 B, 2 720 B over the old cap, attributable to git's todo line forms,
# the verbatim done/todo text, the begun state written before post-checkout and the
# resume refusals — runtime code in every distribution form, none removable without
# dropping the behaviour.
# Raised 1585 -> 1590 KiB by the kept-conflict work: the measured pack landed at
# 1 626 797 B, 3 757 B over the old cap, attributable to the paths a conflict stop
# leaves alone, the hidden-file deletions, the gitlink distinct types, the failed-merge
# rewind and the stash blob check — runtime code in every distribution form, none
# removable without dropping the behaviour.
# Raised 1590 -> 1594 KiB by the virtual merge base: the measured pack landed at
# 1 632 018 B, 3 858 B over the old cap, attributable to the fold of several merge
# bases, the synthetic virtual commit walk, the inner-merge settle and settings, the
# recursive driver and the spliced subtree write — runtime code in every distribution
# form, none removable without dropping the behaviour.
# Raised 1594 -> 1596 KiB by the same run's review folds: the measured pack landed at
# 1 633 406 B, 1 150 B over the old cap, attributable to git's merge-driver temp files and
# refusals, the sequencer stops and resumes git keeps, and the textconv blob staging —
# runtime code in every distribution form, none removable without dropping the behaviour.
# Raised 1596 -> 1597 KiB by the skip-worktree not-uptodate refusal: the measured pack landed at
# 1 635 187 B, 883 B over the old cap, attributable to git's verify_uptodate check for
# skip-worktree and assume-unchanged entries, the skip-worktree bit kept on write, and the
# first-path refusal per surface — runtime code in every distribution form, none removable
# without dropping the behaviour.
# Raised 1597 -> 1598 KiB by the same run's rewritten-list fold: the measured pack landed at
# 1 635 337 B, 9 B over the old cap, attributable to the refused --rebase-merges reset step
# keeping rewritten-list as git does — runtime code in every distribution form, none removable
# without dropping the behaviour.
# Raised 1598 -> 1602 KiB by the rename-against-type-change arms: the measured pack landed at
# 1 638 553 B, 2 201 B over the old cap, attributable to the type-change, taken-split and
# directory-in-the-way arms of the rename merge — runtime code in every distribution form,
# none removable without dropping the behaviour.
# Raised 1602 -> 1604 KiB by the same run's review folds: the measured pack landed at
# 1 640 532 B, 84 B over the old cap, attributable to the source merge after directory renames,
# the rename back to its own source and the untracked-file refusal — runtime code in every
# distribution form, none removable without dropping the behaviour.
# Raised 1604 -> 1613 KiB by the unmerged-entry and skip-worktree faithfulness work: the
# measured pack landed at 1 650 986 B, 8 490 B over the old cap, attributable to the start
# refresh of the replays and the merge, the per-command marker table, the sequencer
# abort-safety writes, the sparse up-to-date judge and cone cleanup, the stash side copies and
# the flag-out rules of the writers — runtime code in every distribution form, none removable
# without dropping the behaviour.
# Raised 1613 -> 1618 KiB by the abbreviation and patch-id changes: the measured pack landed at
# 1 653 814 B, 2 102 B over the old cap, attributable to the config refusal, the abbreviations
# threaded through the replay engines, the byte-exact patch id and the path quoting — runtime
# code in every distribution form, none removable without dropping the behaviour.
# Raised 1618 -> 1621 KiB by the replay sequence changes: the measured pack landed at 1 656 951 B,
# 119 B over the old cap, attributable to the refused skips and aborts that keep the user's
# commits — runtime code in every distribution form, none removable without dropping the behaviour.
# Raised 1621 -> 1638 KiB by the rebase patch file: the measured pack landed at 1 673 417 B,
# 13 513 B over the old cap, attributable to the built-in hunk heading table, the span finder of
# the regex engine, the diff driver resolution, the hidden submodules and the added config
# refusals — runtime code in every distribution form, none removable without dropping the behaviour.
# Raised 1638 -> 1639 KiB by the commit text encoding work: the measured pack landed at
# 1 677 426 B, 114 B over the old cap, attributable to the lossless commit parser, the charset
# reader, the writer repair, the signature start rule and the signed tag payload rule — runtime
# code in every distribution form, none removable without dropping the behaviour.
# Raised 1639 -> 1646 KiB for the bytes of a ref name: the measured pack stands at 1 683 557 B,
# 5 221 B over the old cap, attributable to the order, the escapes and the refusals of names
# outside UTF-8 and to the config editor by offset — runtime code in every distribution form.
# Raised 1646 -> 1649 KiB for paths that hold raw bytes: the measured pack stands at 1 686 567 B,
# 1 063 B over the old cap, attributable to the path wrappers of the Node adapter, the exact
# listing and the refusals of the child process runners — runtime code of the Node distribution.
# Raised 1649 -> 1654 KiB for judging a file by its exact name before a removal: the measured pack
# stands at 1 690 739 B, 2 163 B over the old cap, attributable to the raw-name checks of checkout,
# sparse, status and stash and to the refusal of a raw driver command — runtime code in every form.
# Raised 1654 -> 1656 KiB for the byte listings and path functions of Deno and Bun: the measured pack
# is 1693699 bytes, 3 over the former cap.
# Raised 1656 -> 1659 KiB for the arguments and the pattern file of sparse-checkout: the measured pack
# is 1696836 bytes, 1092 over the former cap, attributable to the refusals, the cone file grammar and
# its escapes — runtime code in every distribution form.
# Raised 1659 -> 1663 KiB for the message bytes of cherry-pick: the measured pack is 1700665 bytes,
# 1849 over the former cap, attributable to the trailer grammar, the stored cleanup mode and the
# config refusals — runtime code in every distribution form.
# Raised 1663 -> 1678 KiB for the submodule commands that follow the .git of each submodule and
# refuse what git refuses: the measured pack is 1712337 bytes, 1672.2 KiB.
# Raised 1678 -> 1688 KiB for the config lock: the wait, the links and the write order of git:
# the measured pack is 1719167 bytes, 895 over the former cap.
# Raised 1688 -> 1689 KiB for the move of a submodule: the measured pack is 1728771 bytes, 259 over
# the former cap, attributable to the follow-up writes of a moved submodule, the pointer reader that
# resolves a gitdir line as the kernel does and the planning rules of mv — runtime code in every form.
# Raised 1689 -> 1690 KiB for the exclusive create and the one-step rename of the browser adapter:
# the measured pack is 1730007 bytes, 471 over the former cap, attributable to the Web Lock around
# the create, the move that replaces the copy and the reads that look a file up again — runtime
# code of the browser forms, and the doc blocks of the port in every declaration file.
# Raised 1690 -> 1691 KiB for what review added to the browser adapter: the measured pack is
# 1731333 bytes, 773 over the former cap, attributable to the lock that reads and writes share,
# the removal of a file whose exclusive create failed and the copy of a view before it is
# written — runtime code of the browser forms.
# Raised 1691 -> 1692 KiB for the second review cycle of the browser adapter: the measured pack is
# 1732234 bytes, 650 over the former cap, attributable to the one lock every change of a name
# takes, the two names of a rename and the abort of a write that fails — runtime code of the
# browser forms.
SIZE_CAP=$((1692 * 1024))

# Register cleanup before any temp file exists so a failure between two
# creations cannot leak the earlier ones; `rm -f` on the empty placeholders
# is a no-op.
PACKDIR=""
INVENTORY=""
BUNDLE=""
DEFAULT_ENTRY_DIR=""
RESOLVE_DIR=""
cleanup() {
  rm -f "$INVENTORY" "$BUNDLE"
  if [ -n "$PACKDIR" ]; then rm -rf "$PACKDIR"; fi
  if [ -n "$DEFAULT_ENTRY_DIR" ]; then rm -rf "$DEFAULT_ENTRY_DIR"; fi
  if [ -n "$RESOLVE_DIR" ]; then rm -rf "$RESOLVE_DIR"; fi
}
trap cleanup EXIT

# Pack into a private temp directory: `attw --pack` (check:exports) packs the
# same default filename into the repo root, and the two checks run
# concurrently under wireit — sharing the root makes each one's cleanup race
# the other's. `npm pack` prints the tarball filename on stdout; capture that
# directly so we never pick up a stale .tgz from a previously-interrupted run.
PACKDIR=$(mktemp -d -t tsgit-pack.XXXXXX)
TARBALL="$PACKDIR/$(npm pack --silent --pack-destination "$PACKDIR")"
INVENTORY=$(mktemp -t tsgit-tarball-inventory.XXXXXX)
BUNDLE=$(mktemp -t tsgit-browser-bundle.XXXXXX)
SIZE=$(wc -c < "$TARBALL" | tr -d ' ')

# Subpath resolution guard (R-644). `attw --pack` enumerates `exports`
# keys literally and prints "(wildcard)" for a pattern without resolving
# anything behind it — that is precisely how a `./commands/*` wildcard whose
# only built file was `commands/index` shipped past a green check:exports
# while every other command subpath 404'd. This proves what attw cannot:
# every concrete specifier the packed `exports` map promises — explicit keys
# and wildcard expansions alike — actually loads. It runs unconditionally
# (not gated by QUICK) because it is the check this file exists to host, and
# early — before any content/shape check below — so a broken specifier fails
# on its own resolution error rather than as a side effect of some other
# check tripping over the same missing file. Resolved against the packed
# tree, never the worktree's dist/, or it would verify files
# `files: ["dist","LICENSE","README.md"]` might not ship; and through
# Node's own resolver via dynamic `import()`, never path arithmetic, because
# the defect is a *resolution* failure and path arithmetic proves nothing
# about it.
RESOLVE_DIR=$(mktemp -d -t tsgit-resolve.XXXXXX)
mkdir -p "$RESOLVE_DIR/node_modules/@scolladon"
tar -xzf "$TARBALL" -C "$RESOLVE_DIR"
mv "$RESOLVE_DIR/package" "$RESOLVE_DIR/node_modules/@scolladon/tsgit"
# Name-less sentinel package.json at the staged root: it stops Node's upward
# package.json walk, so the eval referrer below can never self-reference the
# WORKTREE's package.json. Without it, imports of "@scolladon/tsgit/..." from
# a repo-rooted cwd resolve through the worktree exports map into the
# worktree dist/ — verifying files the tarball might not ship, which is the
# exact defect class this guard exists to catch.
printf '{"type":"module"}\n' > "$RESOLVE_DIR/package.json"

(cd "$RESOLVE_DIR" && node --input-type=module -e '
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";

const pkgDir = path.resolve("node_modules/@scolladon/tsgit");
const pkg = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));

// A leaf conditions node carries a `default` runtime target somewhere in
// its condition tree (node/browser/default, import/require, ...); walk
// down to the first one found — every branch of a given key shares the
// same `*` position, so any branch is representative for wildcard expansion.
const findRuntimeTarget = (node) => {
  if (node === null || typeof node !== "object") return undefined;
  if (typeof node.default === "string") return node.default;
  for (const child of Object.values(node)) {
    const found = findRuntimeTarget(child);
    if (found !== undefined) return found;
  }
  return undefined;
};

const specifiers = new Set();
const failures = [];
for (const [key, node] of Object.entries(pkg.exports ?? {})) {
  const target = findRuntimeTarget(node);
  if (target === undefined) continue;
  if (!key.includes("*")) {
    specifiers.add(key);
    continue;
  }
  const keyDir = path.posix.dirname(key);
  const targetDir = path.posix.dirname(target);
  const targetSuffix = path.posix.basename(target).replace("*", "");
  const absTargetDir = path.join(pkgDir, targetDir);
  if (!existsSync(absTargetDir)) {
    failures.push(`${key}: wildcard target directory ${targetDir} missing from tarball`);
    continue;
  }
  let expanded = 0;
  for (const file of readdirSync(absTargetDir)) {
    if (!file.endsWith(targetSuffix)) continue;
    const stem = file.slice(0, -targetSuffix.length);
    specifiers.add(`${keyDir}/${stem}`);
    expanded += 1;
  }
  if (expanded === 0) {
    failures.push(`${key}: wildcard expanded to zero specifiers in ${targetDir}`);
  }
}

// Self-check: every resolved URL must live inside this staged tree. If a
// future edit moves the cwd back out of the staged dir, self-reference would
// silently re-target the worktree — this assertion turns that into a failure.
const { pathToFileURL } = await import("node:url");
const stagedPrefix = pathToFileURL(path.resolve("node_modules/@scolladon/tsgit/")).href;
for (const key of [...specifiers].sort()) {
  const specifier = key === "." ? pkg.name : `${pkg.name}${key.slice(1)}`;
  try {
    const resolved = import.meta.resolve(specifier);
    if (!resolved.startsWith(stagedPrefix)) {
      failures.push(`${specifier}: resolved outside the staged tarball tree (${resolved})`);
      continue;
    }
    await import(specifier);
  } catch (err) {
    failures.push(`${specifier}: ${err.code ?? err.message}`);
  }
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`${specifiers.size} export subpaths resolve.`);
') || {
  echo "FAIL: one or more exports subpaths failed to resolve from the packed tarball" >&2
  exit 1
}

tar -tzf "$TARBALL" >"$INVENTORY"

# Required content.
grep -E "^package/dist/" "$INVENTORY" >/dev/null || {
  echo "FAIL: tarball missing dist/" >&2
  exit 1
}
grep -E "^package/package\.json$" "$INVENTORY" >/dev/null || {
  echo "FAIL: tarball missing package.json" >&2
  exit 1
}
grep -E "^package/LICENSE$" "$INVENTORY" >/dev/null || {
  echo "FAIL: tarball missing LICENSE" >&2
  exit 1
}
grep -E "^package/README\.md$" "$INVENTORY" >/dev/null || {
  echo "FAIL: tarball missing README.md" >&2
  exit 1
}
# The CDN root URLs resolve through the package's top-level unpkg/jsdelivr
# fields, so the expected bundle path is derived from them — the fields become
# verified claims: dropping one, letting them disagree, or renaming the rollup
# output without updating them all fail here instead of shipping silently.
UNPKG_FIELD=$(node -p "require('./package.json').unpkg ?? ''")
JSDELIVR_FIELD=$(node -p "require('./package.json').jsdelivr ?? ''")
if [ -z "$UNPKG_FIELD" ] || [ "$UNPKG_FIELD" != "$JSDELIVR_FIELD" ]; then
  echo "FAIL: package.json unpkg/jsdelivr must both name the browser bundle (unpkg='${UNPKG_FIELD}' jsdelivr='${JSDELIVR_FIELD}')" >&2
  exit 1
fi
BUNDLE_MEMBER="package/${UNPKG_FIELD#./}"
grep -Fx "$BUNDLE_MEMBER" "$INVENTORY" >/dev/null || {
  echo "FAIL: tarball missing ${UNPKG_FIELD} (the unpkg/jsdelivr target)" >&2
  exit 1
}

# Forbidden content.
for forbidden in "^package/src/" "^package/test/" "^package/reports/" "^package/\.claude/" "^package/\.github/" "^package/.*\.map$"; do
  if grep -E "$forbidden" "$INVENTORY" >/dev/null; then
    echo "FAIL: tarball contains forbidden path matching ${forbidden}" >&2
    exit 1
  fi
done

# Artefact shape. The browser bundle is the no-build CDN entry: a <script
# type="module"> must fetch it and nothing else. Any surviving module specifier
# means the build re-split and consumers would pay extra round trips. The
# static-import predicate anchors on statement position (start of line, or
# after ; }) so the word "import" inside a string literal does not trip the
# gate; the dynamic-import predicate needs no anchor because the `("`/`('`
# suffix does not occur in prose.
tar -xzOf "$TARBALL" "$BUNDLE_MEMBER" >"$BUNDLE"

if LC_ALL=C grep -aqE '(^|[;}])[[:space:]]*import[[:space:]]*[{*'\''"(A-Za-z]' "$BUNDLE"; then
  echo "FAIL: browser bundle contains an import statement — it is not single-file" >&2
  exit 1
fi
if LC_ALL=C grep -aqE 'import[[:space:]]*\([[:space:]]*["'\'']' "$BUNDLE"; then
  echo "FAIL: browser bundle contains a dynamic import — it is not single-file" >&2
  exit 1
fi
if LC_ALL=C grep -aqE '[}][[:space:]]*from[[:space:]]*["'\'']' "$BUNDLE"; then
  echo "FAIL: browser bundle contains a re-export — it is not single-file" >&2
  exit 1
fi
if LC_ALL=C grep -aqE '(^|[^A-Za-z0-9_$])export[[:space:]]*\*[[:space:]]*from' "$BUNDLE"; then
  echo "FAIL: browser bundle contains a star re-export — it is not single-file" >&2
  exit 1
fi
if LC_ALL=C grep -aqE '(import|from|require)[^"'\'']*["'\'']node:' "$BUNDLE"; then
  echo "FAIL: browser bundle references a node: specifier — it cannot run in a browser" >&2
  exit 1
fi

# The default entry (package.json "." default condition + ./auto/memory) and
# the browser entry are the runtime-agnostic ones: a node: specifier there
# hard-fails any runtime without node builtins (plain browsers, workerd without
# nodejs_compat). Check each entry file AND every chunk in its import graph,
# and refuse the node adapter itself — a shared chunk that imports it drags
# every node: external along, so naming the chunk pins the cause, not just the
# symptom.
DEFAULT_ENTRY_DIR=$(mktemp -d -t tsgit-default-entry.XXXXXX)
tar -xzf "$TARBALL" -C "$DEFAULT_ENTRY_DIR" 'package/dist/esm'
if ! DEFAULT_ENTRY_DIR="$DEFAULT_ENTRY_DIR" node --input-type=module -e '
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
const esmRoot = resolve(process.env.DEFAULT_ENTRY_DIR, "package/dist/esm");
const neutralEntries = ["index.default.js", "index.browser.js"];
const nodeAdapterPathRe = /(?:^|\/)(?:chunks\/adapter-node-[^/]*|adapters\/node\/[^/]*)\.js$/;
const specifierRe = /(?:import|from)\s*["'"'"']([^"'"'"']+)["'"'"']|import\s*\(\s*["'"'"']([^"'"'"']+)["'"'"']\s*\)/g;
const violationsFrom = (entry) => {
  const violations = [];
  const seen = new Set();
  const queue = [resolve(esmRoot, entry)];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const fromFile = relative(esmRoot, file);
    if (nodeAdapterPathRe.test(fromFile)) violations.push(`${entry} reaches the node adapter ${fromFile}`);
    for (const match of readFileSync(file, "utf8").matchAll(specifierRe)) {
      const spec = match[1] ?? match[2];
      if (spec === undefined) continue;
      if (spec.startsWith("node:")) violations.push(`${entry} reaches "${spec}" via ${fromFile}`);
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
    }
  }
  return violations;
};
const violations = neutralEntries.flatMap(violationsFrom);
if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}
console.log(`${neutralEntries.join(" and ")} reach no node: specifier and no node adapter.`);
' ; then
  echo "FAIL: a runtime-agnostic entry (index.default.js / index.browser.js) reaches the node adapter or a node: specifier" >&2
  exit 1
fi

# The single-file checks above are absence-only and a CommonJS artefact would
# pass them all; assert the bundle is actually ESM by requiring a
# statement-position export to survive minification.
if ! LC_ALL=C grep -aqE '(^|[;}])[[:space:]]*export[[:space:]]*[{*]' "$BUNDLE"; then
  echo "FAIL: browser bundle carries no export statement — it is not an ESM module" >&2
  exit 1
fi

# Export parity. The bundle must expose exactly the surface the code-split
# browser entry exposes — no addition, no removal. Both files are imported
# from dist/, which is byte-for-byte what npm pack just archived; the bundle
# path is the same unpkg-derived one every other check uses.
BUNDLE_REL="${UNPKG_FIELD#./}" node --input-type=module -e '
import { pathToFileURL } from "node:url";
const root = pathToFileURL(process.cwd() + "/").href;
const esm = Object.keys(await import(new URL("dist/esm/index.browser.js", root).href)).sort();
const bundle = Object.keys(await import(new URL(process.env.BUNDLE_REL, root).href)).sort();
const missing = esm.filter((name) => !bundle.includes(name));
const extra = bundle.filter((name) => !esm.includes(name));
if (missing.length > 0 || extra.length > 0) {
  console.error(`missing from bundle: [${missing.join(", ")}] — extra in bundle: [${extra.join(", ")}]`);
  process.exit(1);
}
' || {
  echo "FAIL: browser bundle export set differs from dist/esm/index.browser.js" >&2
  exit 1
}

# Resolution check — call the pinned, locally-installed attw rather than
# `npx --yes` so the version cannot drift between this check and the published
# release. node_modules/.bin/attw is provisioned by `npm ci` upstream.
if (( QUICK == 0 )); then
  node_modules/.bin/attw --pack "$TARBALL" --profile node16 || {
    echo "FAIL: arethetypeswrong reported issues" >&2
    exit 1
  }
fi

# Size cap last: every structural check above (subpath resolution, the
# neutral-entry node:/adapter-node walk, bundle shape, types) reports first, so
# an over-cap tarball can never hide a leak behind its size failure.
if (( SIZE > SIZE_CAP )); then
  echo "FAIL: tarball $(basename "$TARBALL") is ${SIZE} bytes (cap ${SIZE_CAP})" >&2
  exit 1
fi

echo "OK: tarball $(basename "$TARBALL") verified at ${SIZE} bytes."
